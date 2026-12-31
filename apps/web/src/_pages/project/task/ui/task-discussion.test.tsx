import { onlineManager, type QueryClient, QueryObserver } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { io } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  CHANNEL_REMOVED_EVENT,
  MESSAGE_BODY_MAX_LENGTH,
  MESSAGE_DELETED_EVENT,
  type MessageResponse,
  THREAD_REPLY_DELETED_EVENT,
  THREAD_REPLY_NEW_EVENT,
  THREAD_REPLY_UPDATED_EVENT,
  type ThreadReplyResponse,
} from '@app/contracts';
import { useChannelAccessEvents } from '@/entities/channel';
import { dropDiscussionDrafts } from '@/entities/task';
import { getSocket, resetConnectionStore, resetSocket, sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { TaskDiscussion } from './task-discussion';
import { TaskView } from './task-view';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

const CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876e01';
const ROOT = '0198e99f-5b4d-7b3f-b58f-0e675c876e02';
const ANN = '0198e99f-5b4d-7b3f-b58f-0e675c876e03';
const ME = '0198e99f-5b4d-7b3f-b58f-0e675c876e04';
const TASK_URL = '/api/workspaces/alpha/projects/WEB/tasks/WEB-12';
const REPLIES_URL = `/api/channels/${CHANNEL}/messages/${ROOT}/replies`;
const LOST_CHANNEL = 'The discussion is in a channel you cannot read.';
const NOT_LOADED = 'Couldn’t load the discussion.';
const thread = { readable: true, rootId: ROOT, channelId: CHANNEL };
const NO_THREAD = { readable: false };
const NO_SOURCE = {
  messageId: null,
  channelId: null,
  authorName: null,
  preview: null,
  deleted: false,
  channelReadable: false,
};
const task = {
  id: '0198e99f-5b4d-7b3f-b58f-0e675c876ec1',
  key: 'WEB-12',
  number: 12,
  title: 'Launch',
  description: '',
  status: 'TODO',
  column: { id: '0198e99f-5b4d-7b3f-b58f-0e675c876ea1', name: 'To do', category: 'TODO' },
  author: { id: ANN, name: 'Ann' },
  assignee: null,
  version: 1,
  createdAt: '2026-11-30T14:05:00.000Z',
  priority: 'MEDIUM',
  dueAt: null,
  sourceMessage: {
    messageId: ROOT,
    channelId: CHANNEL,
    authorName: 'Ann',
    preview: 'Source preview',
    deleted: false,
    channelReadable: true,
  },
  thread: thread as object | null,
};

const root: MessageResponse = {
  id: ROOT,
  seq: '1',
  channelId: CHANNEL,
  authorId: ANN,
  clientMsgId: '019a8f00-0000-7000-8000-000000000005',
  body: 'Shall we launch?',
  createdAt: '2026-12-10T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

const id = (threadSeq: number, kind = 'a') =>
  `019a8f00-0000-7000-8000-${kind.repeat(4)}${String(threadSeq).padStart(8, '0')}`;

const reply = (threadSeq: number, change: Partial<ThreadReplyResponse> = {}) => ({
  channelId: CHANNEL,
  authorId: ANN,
  createdAt: root.createdAt,
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
  id: id(threadSeq),
  clientMsgId: id(threadSeq, 'c'),
  body: `reply ${String(threadSeq)}`,
  parentId: ROOT,
  threadSeq,
  ...change,
});

const refusal = (status: number, code: string) =>
  HttpResponse.json({ statusCode: status, code, message: 'refused' }, { status });

type Handler = (...args: unknown[]) => void;

function emitter() {
  const listeners = new Map<string, Set<Handler>>();
  return {
    on: (event: string, listener: Handler) => {
      listeners.set(event, (listeners.get(event) ?? new Set<Handler>()).add(listener));
    },
    off: (event: string, listener: Handler) => {
      listeners.get(event)?.delete(listener);
    },
    emit: (event: string, ...args: unknown[]) => {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
    },
    count: (event: string) => listeners.get(event)?.size ?? 0,
  };
}

function LiveEvents() {
  useChannelAccessEvents();
  return null;
}

/** A request on its way: `answer` lets it go. */
type Held = () => void;

interface Sent {
  clientMsgId: string;
  body: string;
}

/**
 * The api and the socket behind an open card. `hold*` keeps the next requests until their entry in
 * `held*` is called; what they answer is decided when they were asked, as by the real api.
 */
function setUp(stored: ThreadReplyResponse[] = [reply(1), reply(2)]) {
  const transport = { ...emitter(), io: emitter(), connected: false, active: true };
  vi.mocked(io).mockImplementation((() => ({
    ...transport,
    connect: vi.fn(),
    disconnect: vi.fn(),
  })) as unknown as typeof io);
  const api = {
    task: task as object,
    root,
    stored,
    pageSize: 50,
    /** Answers with the first page always, and says that there is more. */
    ignoresCursor: false,
    refuse: null as (() => Response | null) | null,
    refuseTask: null as (() => Response) | null,
    refuseSend: null as (() => Response) | null,
    taskReads: 0,
    reads: [] as number[],
    sent: [] as Sent[],
    holdReads: false,
    heldReads: [] as Held[],
    holdSends: false,
    heldSends: [] as Held[],
    holdTasks: false,
    heldTasks: [] as Held[],
  };
  server.use(
    http.get(TASK_URL, async () => {
      api.taskReads += 1;
      const answer = api.refuseTask?.() ?? HttpResponse.json(api.task);
      if (api.holdTasks) await new Promise<void>((resolve) => api.heldTasks.push(resolve));
      return answer;
    }),
    http.get(`${TASK_URL}/events`, () => HttpResponse.json({ events: [], nextCursor: null })),
    http.get('/api/workspaces/alpha/members', () =>
      HttpResponse.json([{ userId: ANN, name: 'Ann Lee', role: 'MEMBER' }]),
    ),
    http.get('/api/auth/me', () => HttpResponse.json({ id: ME, name: 'Me' })),
    http.get(REPLIES_URL, async ({ request }) => {
      const after = Number(new URL(request.url).searchParams.get('afterThreadSeq'));
      api.reads.push(after);
      const rest = api.stored.filter(({ threadSeq }) => api.ignoresCursor || threadSeq > after);
      const answer =
        api.refuse?.() ??
        HttpResponse.json({
          root: api.root,
          replies: rest.slice(0, api.pageSize),
          hasMore: api.ignoresCursor || rest.length > api.pageSize,
        });
      if (api.holdReads) await new Promise<void>((resolve) => api.heldReads.push(resolve));
      return answer;
    }),
    http.post(REPLIES_URL, async ({ request }) => {
      const body = (await request.json()) as Sent;
      api.sent.push(body);
      const refused = api.refuseSend?.();
      const last = api.stored.at(-1)?.threadSeq ?? 0;
      const answer = reply(last + 1, {
        authorId: ME,
        id: id(last + 1, 'b'),
        body: body.body,
        clientMsgId: body.clientMsgId,
      });
      if (api.holdSends) await new Promise<void>((resolve) => api.heldSends.push(resolve));
      return refused ?? HttpResponse.json(answer, { status: 201 });
    }),
  );
  // The query client tells its observers in a timer.
  const emit = (event: string, payload?: unknown) =>
    act(async () => {
      transport.emit(event, payload);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  const announce = (added: ThreadReplyResponse) => {
    const summary = { replyCount: added.threadSeq, lastReplyAt: root.createdAt };
    return emit(THREAD_REPLY_NEW_EVENT, {
      reply: added,
      thread: { ...summary, recentReplierIds: [added.authorId] },
    });
  };
  return { api, transport, emit, announce };
}

async function openCard(
  stored?: ThreadReplyResponse[],
  prepare?: (api: ReturnType<typeof setUp>['api']) => void,
) {
  const all = setUp(stored);
  prepare?.(all.api);
  getSocket();
  sessionStore.setState({ accessToken: 'token' });
  const view = renderWithApi(
    <>
      <LiveEvents />
      <TaskView workspaceSlug="alpha" projectKey="WEB" taskKey="WEB-12" />
    </>,
  );
  await screen.findByRole('heading', { name: 'Launch' });
  return { ...all, ...view };
}

const reopen = async (queryClient: QueryClient) => {
  const view = renderWithApi(<TaskView workspaceSlug="alpha" projectKey="WEB" taskKey="WEB-12" />, {
    queryClient,
  });
  await screen.findByRole('heading', { name: 'Launch' });
  return view;
};

const block = () => screen.getByRole('region', { name: 'Discussion' });
const list = () => screen.getByRole('group', { name: 'Messages of the discussion' });
const bodies = () =>
  screen
    .queryAllByRole('group', { name: 'Messages of the discussion' })
    .flatMap((group) =>
      within(group).queryAllByText(
        /^(reply \d+|edited \d+|Shall we launch\?|mine|Message deleted)$/,
      ),
    )
    .map(({ textContent }) => textContent);
const field = () => screen.getByRole('textbox', { name: 'Reply to the discussion' });
const settle = (ms = 60) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const release = async (held: Held[], index = 0) => {
  await waitFor(() => {
    expect(held.length).toBeGreaterThan(index);
  });
  held[index]!();
};

/** Small and seeded, so that a failure can be run again. */
function randomOf(seed: number) {
  let state = seed * 0x9e3779b9;
  return (limit: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * limit);
  };
}

beforeEach(() => {
  sessionStore.setState({ accessToken: undefined });
  resetConnectionStore();
  resetSocket();
});

afterEach(() => {
  onlineManager.setOnline(true);
  vi.restoreAllMocks();
});

describe('The discussion on the task card (UL-1023)', () => {
  it('shows the root and the replies of a task made from a message', async () => {
    await openCard([reply(1), reply(2, { body: `ask <@${ANN}>` })]);
    expect(await within(block()).findByText('reply 1')).toBeInTheDocument();
    expect(await within(block()).findByText('@Ann Lee')).toBeInTheDocument();
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1']);
    expect(within(block()).getAllByText('Ann Lee')).toHaveLength(3);
    expect(within(block()).getByRole('link', { name: 'Open in the channel' })).toHaveAttribute(
      'href',
      `/workspaces/alpha/channels/${CHANNEL}?thread=${ROOT}`,
    );
  });

  it('shows nothing for a task without a thread', async () => {
    const { api } = await openCard([], (server) => {
      server.task = { ...task, sourceMessage: null, thread: null };
    });
    await settle();
    expect(screen.queryByRole('region', { name: 'Discussion' })).not.toBeInTheDocument();
    expect(api.reads).toEqual([]);
  });

  it('says that there are no replies yet, and tells it when the read fails', async () => {
    const { api } = await openCard([], (server) => {
      server.refuse = () => new HttpResponse(null, { status: 500 });
    });
    expect(await screen.findByText('Couldn’t load the discussion.')).toBeInTheDocument();
    api.refuse = null;
    await userEvent.click(within(block()).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No replies yet')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Messages of the discussion' })).toHaveFocus();
  });

  it('asks for nothing without the channel, and opens on a press once it may be read', async () => {
    const { api, queryClient } = await openCard([reply(1)], (server) => {
      server.task = { ...task, sourceMessage: NO_SOURCE, thread: NO_THREAD };
    });
    expect(within(block()).getByText(LOST_CHANNEL)).not.toHaveClass('invisible');
    api.task = task;
    await act(() => queryClient.invalidateQueries({ queryKey: [TASK_URL] }));
    const show = await within(block()).findByRole('button', { name: 'Show the discussion' });
    await settle();
    expect(api.reads).toEqual([]);
    expect(screen.queryByRole('textbox', { name: 'Reply to the discussion' })).toBeNull();
    await userEvent.click(show);
    expect(await within(block()).findByText('reply 1')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Messages of the discussion' })).toHaveFocus();
  });

  it('reads the later replies on a press, from the end of what is loaded', async () => {
    const { api } = await openCard(
      [1, 2, 3, 4, 5].map((seq) => reply(seq)),
      (server) => {
        server.pageSize = 2;
      },
    );
    const more = await screen.findByRole('button', { name: 'Show later replies' });
    expect(api.reads).toEqual([0]);
    await userEvent.click(more);
    expect(await screen.findByText('reply 4')).toBeInTheDocument();
    expect(api.reads).toEqual([0, 2]);
    await userEvent.click(screen.getByRole('button', { name: 'Show later replies' }));
    expect(await screen.findByText('reply 5')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show later replies' })).toBeNull();
    // Loaded by the reader, so not announced as new.
    expect(screen.queryByText(/new repl/)).toBeNull();
  });
});

describe('The discussion live', () => {
  it('adds a new reply without a reload and ignores one of another thread', async () => {
    const { api, announce } = await openCard();
    await screen.findByText('reply 2');
    await announce(reply(3, { parentId: CHANNEL, body: 'reply 33' }));
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2']);
    await announce(reply(3));
    await announce(reply(3));
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2', 'reply 3']);
    expect(within(block()).getByText('1 new reply')).toBeInTheDocument();
    expect(api.reads).toEqual([0]);
  });

  it('changes an edited and a deleted reply in place, and no older copy brings them back', async () => {
    const { emit } = await openCard();
    await screen.findByText('reply 2');
    await emit(THREAD_REPLY_UPDATED_EVENT, {
      reply: reply(1, { body: 'edited 1', version: 3, editedAt: root.createdAt }),
    });
    await emit(THREAD_REPLY_UPDATED_EVENT, { reply: reply(1, { body: 'edited 0', version: 2 }) });
    await emit(THREAD_REPLY_DELETED_EVENT, {
      reply: reply(2, { body: '', version: 2, deletedAt: root.createdAt }),
    });
    await emit(THREAD_REPLY_UPDATED_EVENT, { reply: reply(2, { body: 'edited 2', version: 5 }) });
    expect(bodies()).toEqual(['Shall we launch?', 'edited 1', 'Message deleted']);
    await emit(MESSAGE_DELETED_EVENT, {
      message: { ...root, body: '', version: 2, deletedAt: root.createdAt },
    });
    expect(bodies()).toEqual(['Message deleted', 'edited 1', 'Message deleted']);
  });

  it('re-reads from the last reply without a gap instead of appending past it', async () => {
    const { api, announce } = await openCard();
    await screen.findByText('reply 2');
    api.stored = [1, 2, 3, 4].map((seq) => reply(seq));
    api.holdReads = true;
    await announce(reply(4));
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2']);
    await release(api.heldReads);
    expect(await screen.findByText('reply 3')).toBeInTheDocument();
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2', 'reply 3', 'reply 4']);
    expect(api.reads).toEqual([0, 2]);
  });

  it('keeps what was heard during the first read, and reads on past a gap', async () => {
    const { api, announce, emit } = await openCard([reply(1), reply(2)], (server) => {
      server.holdReads = true;
    });
    await waitFor(() => {
      expect(api.heldReads).toHaveLength(1);
    });
    await emit(THREAD_REPLY_UPDATED_EVENT, { reply: reply(1, { body: 'edited 1', version: 2 }) });
    await announce(reply(4));
    api.stored = [reply(1, { body: 'edited 1', version: 2 }), reply(2), reply(3), reply(4)];
    api.holdReads = false;
    await release(api.heldReads);
    expect(await screen.findByText('reply 4')).toBeInTheDocument();
    expect(bodies()).toEqual(['Shall we launch?', 'edited 1', 'reply 2', 'reply 3', 'reply 4']);
    expect(api.reads).toEqual([0, 2]);
  });

  it('reads the missed replies and edits after a reconnect', async () => {
    const { api, emit } = await openCard();
    await screen.findByText('reply 2');
    api.stored = [reply(1, { body: 'edited 1', version: 2 }), reply(2), reply(3)];
    await emit('connect');
    expect(await screen.findByText('reply 3')).toBeInTheDocument();
    expect(bodies()).toEqual(['Shall we launch?', 'edited 1', 'reply 2', 'reply 3']);
  });

  it('reads every loaded page again after a reconnect', async () => {
    const { api, emit } = await openCard(
      [1, 2, 3, 4, 5].map((seq) => reply(seq)),
      (server) => {
        server.pageSize = 2;
      },
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Show later replies' }));
    await screen.findByText('reply 4');
    api.stored[2] = reply(3, { body: 'edited 3', version: 2 });
    await emit('connect');
    expect(await screen.findByText('edited 3')).toBeInTheDocument();
    expect(api.reads).toEqual([0, 2, 0, 2]);
  });

  it('reads again also what came live after the first page', async () => {
    const { api, emit, announce } = await openCard([reply(1), reply(2)], (server) => {
      server.pageSize = 2;
    });
    await screen.findByText('reply 2');
    for (const seq of [3, 4, 5]) await announce(reply(seq));
    api.stored = [
      reply(1),
      reply(2),
      reply(3),
      reply(4),
      reply(5, { body: 'edited 5', version: 2 }),
    ];
    await emit('connect');
    expect(await screen.findByText('edited 5')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show later replies' })).toBeNull();
  });

  it('does not ask for ever a server that has more and brings nothing further', async () => {
    const { api } = await openCard([reply(1), reply(2)], (server) => {
      server.ignoresCursor = true;
    });
    const more = await screen.findByRole('button', { name: 'Show later replies' });
    await userEvent.click(more);
    await settle();
    expect(api.reads).toEqual([0, 2]);
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2']);
    expect(screen.getByRole('button', { name: 'Show later replies' })).toBeEnabled();
  });

  it('asks anew when the connection comes during the first read', async () => {
    const { api, emit } = await openCard([reply(1)], (server) => {
      server.holdReads = true;
    });
    await waitFor(() => {
      expect(api.heldReads).toHaveLength(1);
    });
    api.stored = [reply(1), reply(2)];
    await emit('connect');
    await release(api.heldReads);
    await release(api.heldReads, 1);
    expect(await screen.findByText('reply 2')).toBeInTheDocument();
  });

  it('follows nothing once the card is closed', async () => {
    const { api, transport, queryClient, unmount } = await openCard();
    await screen.findByText('reply 2');
    expect(transport.count(THREAD_REPLY_NEW_EVENT)).toBe(1);
    api.holdSends = true;
    await userEvent.type(field(), 'mine{Enter}');
    await waitFor(() => {
      expect(api.heldSends).toHaveLength(1);
    });
    unmount();
    await release(api.heldSends);
    await settle();
    expect(transport.count(THREAD_REPLY_NEW_EVENT)).toBe(0);
    expect(queryClient.getQueryData(['task-thread', CHANNEL, ROOT]) ?? null).toBeNull();
  });
});

describe('A reply from the card', () => {
  it('sends on Enter, clears the field and shows the reply once', async () => {
    const { api, announce } = await openCard();
    await screen.findByText('reply 2');
    api.holdSends = true;
    await userEvent.type(field(), 'mi{Shift>}{Enter}{/Shift}');
    expect(field()).toHaveValue('mi\n');
    await userEvent.clear(field());
    await userEvent.type(field(), 'mine{Enter}{Enter}');
    await waitFor(() => {
      expect(api.heldSends).toHaveLength(1);
    });
    const stored = reply(3, {
      authorId: ME,
      id: id(3, 'b'),
      body: 'mine',
      clientMsgId: api.sent[0]!.clientMsgId,
    });
    await announce(stored);
    await release(api.heldSends);
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    await announce(stored);
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2', 'mine']);
    expect(api.sent).toHaveLength(1);
    expect(field()).toHaveFocus();
    expect(screen.queryByText(/new repl/)).toBeNull();
  });

  it('shows an own reply past the loaded page', async () => {
    await openCard(
      [1, 2, 3].map((seq) => reply(seq)),
      (server) => {
        server.pageSize = 2;
      },
    );
    await screen.findByText('reply 2');
    await userEvent.type(field(), 'mine{Enter}');
    expect(await within(list()).findByText('mine')).toBeInTheDocument();
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2', 'mine']);
    expect(screen.getByRole('button', { name: 'Show later replies' })).toBeInTheDocument();
  });

  it.each(['the answer alone', 'the answer, then its event', 'the event, then the answer'])(
    'shows an own reply past the first page that comes before that page: %s',
    async (order) => {
      const { api, announce, queryClient, unmount } = await openCard(
        [1, 2, 3].map((seq) => reply(seq)),
        (server) => {
          server.pageSize = 2;
        },
      );
      await screen.findByText('reply 2');
      api.holdSends = true;
      await userEvent.type(field(), 'mine{Enter}');
      await waitFor(() => {
        expect(api.heldSends).toHaveLength(1);
      });
      // Closed and opened again: a reader with nothing loaded yet.
      api.holdReads = true;
      unmount();
      await reopen(queryClient);
      await waitFor(() => {
        expect(api.heldReads).toHaveLength(1);
      });
      const own = reply(4, {
        authorId: ME,
        id: id(4, 'b'),
        body: 'mine',
        clientMsgId: api.sent[0]!.clientMsgId,
      });
      if (order.startsWith('the event')) await announce(own);
      await release(api.heldSends);
      await waitFor(() => {
        expect(field()).toHaveValue('');
      });
      if (order.endsWith('its event')) await announce(own);
      api.holdReads = false;
      await release(api.heldReads);
      expect(await within(list()).findByText('mine')).toBeInTheDocument();
      expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2', 'mine']);
    },
  );

  it('keeps an own reply that comes before the first page when that read fails', async () => {
    const { api, queryClient, unmount } = await openCard(
      [1, 2, 3].map((seq) => reply(seq)),
      (server) => {
        server.pageSize = 2;
      },
    );
    await screen.findByText('reply 2');
    api.holdSends = true;
    await userEvent.type(field(), 'mine{Enter}');
    await waitFor(() => {
      expect(api.heldSends).toHaveLength(1);
    });
    api.refuse = () => new HttpResponse(null, { status: 500 });
    unmount();
    await settle();
    await reopen(queryClient);
    const retry = await within(block()).findByRole('button', { name: 'Retry' });
    await release(api.heldSends);
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    api.refuse = null;
    await userEvent.click(retry);
    expect(await within(list()).findByText('mine')).toBeInTheDocument();
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2', 'mine']);
  });

  const ownOf = (seq: number, sent: Sent, change: Partial<ThreadReplyResponse> = {}) =>
    reply(seq, {
      authorId: ME,
      id: id(seq, 'b'),
      body: sent.body,
      clientMsgId: sent.clientMsgId,
      ...change,
    });
  const DELETED = { body: '', version: 2, deletedAt: root.createdAt };
  const EDITED = { body: 'edited 6', version: 2, editedAt: root.createdAt };
  const five = [1, 2, 3, 4, 5].map((seq) => reply(seq));

  it.each([
    ['deleted', DELETED, 'Message deleted'],
    ['edited', EDITED, 'edited 6'],
  ])(
    'brings an own reply past the gap up to date when it was %s without the connection',
    async (_, change, text) => {
      const { api, emit } = await openCard(five, (server) => {
        server.pageSize = 2;
      });
      await screen.findByText('reply 2');
      await userEvent.type(field(), 'mine{Enter}');
      await within(list()).findByText('mine');
      await settle();
      api.stored = [...five, ownOf(6, api.sent[0]!, change), reply(7)];
      api.reads = [];
      await emit('connect');
      expect(await within(list()).findByText(text)).toBeInTheDocument();
      // One request for it, and what is around it is still to be read.
      expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2', text]);
      expect(api.reads).toEqual([5, 0]);
      expect(screen.getByRole('button', { name: 'Show later replies' })).toBeInTheDocument();
    },
  );

  it.each([
    ['deleted', DELETED, 'Message deleted'],
    ['edited', EDITED, 'edited 6'],
  ])(
    'brings an own reply from before the first page up to date when it was %s without the connection',
    async (_, change, text) => {
      const { api, emit, queryClient, unmount } = await openCard(five, (server) => {
        server.pageSize = 2;
      });
      await screen.findByText('reply 2');
      api.holdSends = true;
      await userEvent.type(field(), 'mine{Enter}');
      await waitFor(() => {
        expect(api.heldSends).toHaveLength(1);
      });
      api.holdReads = true;
      unmount();
      await reopen(queryClient);
      await waitFor(() => {
        expect(api.heldReads).toHaveLength(1);
      });
      await release(api.heldSends);
      await waitFor(() => {
        expect(field()).toHaveValue('');
      });
      api.stored = [...five, ownOf(6, api.sent[0]!, change)];
      api.holdReads = false;
      await emit('connect');
      expect(await within(list()).findByText(text)).toBeInTheDocument();
      expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2', text]);
    },
  );

  it('does not take a reply of somebody else heard past the gap for an own one', async () => {
    const { api, announce, emit } = await openCard(five, (server) => {
      server.pageSize = 2;
    });
    await screen.findByText('reply 2');
    api.holdReads = true;
    await emit('connect');
    await waitFor(() => {
      expect(api.heldReads).toHaveLength(1);
    });
    await announce(reply(6));
    api.stored = [...five, reply(6)];
    api.holdReads = false;
    await release(api.heldReads);
    await settle();
    api.reads = [];
    await emit('connect');
    await settle();
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2']);
    expect(api.reads).toEqual([0]);
  });

  it('asks once for own replies that stand together, and once more for one further on', async () => {
    const { api, emit } = await openCard(five, (server) => {
      server.pageSize = 2;
    });
    await screen.findByText('reply 2');
    for (const seq of [6, 7, 10]) {
      api.stored = Array.from({ length: seq - 1 }, (_, index) => reply(index + 1));
      await userEvent.type(field(), 'mine{Enter}');
      await waitFor(() => {
        expect(bodies().filter((body) => body === 'mine')).toHaveLength(api.sent.length);
      });
    }
    const own = new Map(
      [6, 7, 10].map((seq, index) => [seq, ownOf(seq, api.sent[index]!, DELETED)]),
    );
    api.stored = Array.from({ length: 10 }, (_, index) => own.get(index + 1) ?? reply(index + 1));
    await settle();
    api.reads = [];
    await emit('connect');
    await waitFor(() => {
      expect(bodies()).toEqual([
        'Shall we launch?',
        'reply 1',
        'reply 2',
        ...Array.from({ length: 3 }, () => 'Message deleted'),
      ]);
    });
    expect(api.reads).toEqual([5, 9, 0]);
  });

  it.each([5, 0])(
    'asks for an own reply past the gap again on a press when the read after %i failed',
    async (failed) => {
      const { api, emit } = await openCard(five, (server) => {
        server.pageSize = 2;
      });
      await screen.findByText('reply 2');
      await userEvent.type(field(), 'mine{Enter}');
      await within(list()).findByText('mine');
      await settle();
      api.stored = [
        reply(1, { body: 'edited 1', version: 2 }),
        ...five.slice(1),
        ownOf(6, api.sent[0]!, DELETED),
      ];
      api.refuse = () =>
        api.reads.at(-1) === failed ? new HttpResponse(null, { status: 500 }) : null;
      await emit('connect');
      expect(await screen.findByText(NOT_LOADED)).toBeInTheDocument();
      expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2', 'mine']);
      api.refuse = null;
      await userEvent.click(screen.getByRole('button', { name: 'Show later replies' }));
      expect(await within(list()).findByText('Message deleted')).toBeInTheDocument();
      expect(bodies()).toEqual([
        'Shall we launch?',
        'edited 1',
        'reply 2',
        'reply 3',
        'reply 4',
        'Message deleted',
      ]);
      // Paid back: the next press reads on from the end.
      api.reads = [];
      await userEvent.click(screen.getByRole('button', { name: 'Show later replies' }));
      await screen.findByText('reply 5');
      expect(api.reads).toEqual([4]);
    },
  );

  it('keeps the text of a lost answer and its key, and gives a changed text a new one', async () => {
    const { api } = await openCard();
    await screen.findByText('reply 2');
    api.refuseSend = () => new HttpResponse(null, { status: 500 });
    await userEvent.type(field(), 'mine{Enter}');
    expect(await screen.findByText('The reply may already be posted')).toBeInTheDocument();
    expect(field()).toHaveValue('mine');
    api.refuseSend = () => refusal(429, 'rate_limit.exceeded');
    await userEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('The reply was not sent')).toBeInTheDocument();
    api.refuseSend = () => new HttpResponse(null, { status: 500 });
    await userEvent.type(field(), '!{Enter}');
    await screen.findByText('The reply may already be posted');
    api.refuseSend = null;
    await userEvent.type(field(), '{Backspace}{Enter}');
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    const [first, second, changed, again] = api.sent.map(({ clientMsgId }) => clientMsgId);
    expect(second).toBe(first);
    expect(changed).not.toBe(first);
    expect(again).toBe(first);
  });

  it('clears the field when an event shows that the lost reply is posted', async () => {
    const { api, announce } = await openCard();
    await screen.findByText('reply 2');
    api.refuseSend = () => new HttpResponse(null, { status: 502 });
    await userEvent.type(field(), 'mine{Enter}');
    await screen.findByText('The reply may already be posted');
    await announce(reply(3, { authorId: ME, body: 'mine', clientMsgId: api.sent[0]!.clientMsgId }));
    await waitFor(() => {
      expect(field()).toHaveValue('');
    });
    expect(screen.queryByText('The reply may already be posted')).toBeNull();
    // The same words again are another reply.
    api.refuseSend = null;
    api.stored = [...api.stored, reply(3)];
    await userEvent.type(field(), 'mine{Enter}');
    await waitFor(() => {
      expect(api.sent).toHaveLength(2);
    });
    expect(api.sent[1]!.clientMsgId).not.toBe(api.sent[0]!.clientMsgId);
  });

  it('does not cut or send a text that is too long', async () => {
    const { api } = await openCard();
    await screen.findByText('reply 2');
    const long = 'a'.repeat(MESSAGE_BODY_MAX_LENGTH + 1);
    await userEvent.click(field());
    await userEvent.paste(long);
    expect(screen.getByText('Shorten the reply to 4000 characters')).toBeInTheDocument();
    await userEvent.keyboard('{Enter}');
    expect(field()).toHaveValue(long);
    expect(api.sent).toEqual([]);
  });

  it('stops offering to send once it is forbidden, until the thread is read again', async () => {
    const { api } = await openCard();
    await screen.findByText('reply 2');
    api.refuseSend = () => refusal(403, 'message.send_forbidden');
    await userEvent.type(field(), 'mine{Enter}');
    expect(await screen.findByText('You cannot reply in this channel')).toBeInTheDocument();
    await userEvent.type(field(), '{Enter}');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(api.sent).toHaveLength(1);
    expect(bodies()).toHaveLength(3);
    expect(field()).toHaveValue('mine');
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    });
    expect(screen.queryByText('You cannot reply in this channel')).toBeNull();
  });
});

describe('Access lost while the card is open', () => {
  it('does not bring an old notice back when the channel is refused after it was lifted', async () => {
    const { api, emit } = await openCard();
    await screen.findByText('reply 2');
    api.refuseSend = () => refusal(403, 'message.send_forbidden');
    await userEvent.type(field(), 'mine{Enter}');
    await screen.findByText('You cannot reply in this channel');
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => {
      expect(screen.queryByText('You cannot reply in this channel')).toBeNull();
    });
    api.task = { ...task, sourceMessage: NO_SOURCE, thread: NO_THREAD };
    await emit(CHANNEL_REMOVED_EVENT, { channelIds: [CHANNEL] });
    await within(block()).findByText(LOST_CHANNEL);
    expect(screen.queryByText('You cannot reply in this channel')).toBeNull();
    expect(within(block()).queryByRole('button', { name: 'Check again' })).toBeNull();
    expect(field()).toHaveValue('mine');
  });

  const expectNothingShown = (reason = LOST_CHANNEL) => {
    expect(within(block()).getByText(reason)).toBeInTheDocument();
    expect(bodies()).toEqual([]);
    expect(screen.queryByText('Source preview')).toBeNull();
    expect(within(block()).queryByRole('link')).toBeNull();
  };

  it.each([403, 404])(
    'shows nothing after a %i until a later read brings it back',
    async (status) => {
      const { api, emit, announce, transport } = await openCard();
      await screen.findByText('reply 2');
      await userEvent.type(field(), 'unsent');
      api.refuse = () => refusal(status, 'channel.not_found');
      api.holdTasks = true;
      await emit('connect');
      await within(block()).findByText(LOST_CHANNEL);
      expectNothingShown();
      await announce(reply(3));
      expectNothingShown();
      expect(transport.count(THREAD_REPLY_NEW_EVENT)).toBe(0);
      expect(field()).toHaveValue('unsent');

      // The first of them was asked for before the refusal.
      await waitFor(() => {
        expect(api.heldTasks).toHaveLength(2);
      });
      await release(api.heldTasks);
      await settle();
      expectNothingShown();
      api.refuse = null;
      await release(api.heldTasks, 1);
      expect(await screen.findByText('reply 2')).toBeInTheDocument();
      expect(screen.getByText('Source preview')).toBeInTheDocument();
      expect(field()).toHaveValue('unsent');
    },
  );

  it.each([
    ['500', 500, 'server.internal'],
    ['429', 429, 'rate_limit.exceeded'],
  ])('offers to check the task again when that fails with a %s', async (_, status, code) => {
    const { api, emit } = await openCard();
    await screen.findByText('reply 2');
    await userEvent.type(field(), 'unsent');
    api.refuse = () => refusal(404, 'channel.not_found');
    api.refuseTask = () => refusal(status, code);
    await emit('connect');
    const check = await within(block()).findByRole('button', { name: 'Check again' });
    expectNothingShown(NOT_LOADED);
    const reads = api.reads.length;

    // It fails once more, then the access is back: the task is asked, and the thread after it.
    await userEvent.click(check);
    await settle();
    expectNothingShown(NOT_LOADED);
    api.refuse = null;
    api.refuseTask = null;
    api.holdTasks = true;
    await userEvent.click(within(block()).getByRole('button', { name: 'Check again' }));
    expect(list()).toHaveFocus();
    await settle();
    expectNothingShown(NOT_LOADED);
    expect(api.reads).toHaveLength(reads);
    await release(api.heldTasks);
    expect(await screen.findByText('reply 2')).toBeInTheDocument();
    expect(screen.getByText('Source preview')).toBeInTheDocument();
    expect(field()).toHaveValue('unsent');
  });

  it('offers no check once a read of the task has confirmed the loss, also after a later failure', async () => {
    const { api, emit, queryClient } = await openCard();
    await screen.findByText('reply 2');
    api.task = { ...task, sourceMessage: NO_SOURCE, thread: NO_THREAD };
    await emit(CHANNEL_REMOVED_EVENT, { channelIds: [CHANNEL] });
    await within(block()).findByText(LOST_CHANNEL);
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    api.refuseTask = () => new HttpResponse(null, { status: 500 });
    const { taskReads } = api;
    await act(() => queryClient.invalidateQueries({ queryKey: [TASK_URL] }));
    await settle();
    expect(api.taskReads).toBe(taskReads + 1);
    expect(within(block()).getByText(LOST_CHANNEL)).toBeInTheDocument();
    expect(within(block()).queryByRole('button', { name: 'Check again' })).toBeNull();
  });

  it('offers the check also on a card opened after the loss', async () => {
    const { api, emit, queryClient, unmount } = await openCard();
    await screen.findByText('reply 2');
    api.refuse = () => refusal(404, 'channel.not_found');
    api.refuseTask = () => new HttpResponse(null, { status: 500 });
    await emit('connect');
    await within(block()).findByRole('button', { name: 'Check again' });
    unmount();
    await reopen(queryClient);
    const show = await within(block()).findByRole('button', { name: 'Show the discussion' });
    await settle();
    api.refuse = null;
    api.refuseTask = null;
    const reads = api.reads.length;
    api.holdTasks = true;
    await userEvent.click(show);
    await settle();
    expectNothingShown(NOT_LOADED);
    expect(api.reads).toHaveLength(reads);
    await release(api.heldTasks);
    expect(await screen.findByText('reply 2')).toBeInTheDocument();
  });

  it('asks the reader after a second refusal instead of asking for ever', async () => {
    const { api, emit } = await openCard();
    await screen.findByText('reply 2');
    api.refuse = () => refusal(404, 'channel.not_found');
    await emit('connect');
    const check = await within(block()).findByRole('button', { name: 'Check again' });
    await settle();
    expect(bodies()).toEqual([]);
    const { taskReads } = api;
    const reads = [...api.reads];
    await settle();
    expect([api.reads, api.taskReads]).toEqual([reads, taskReads]);
    expect(reads).toEqual([0, 0, 0]);
    api.refuse = null;
    await userEvent.click(check);
    expect(await screen.findByText('reply 2')).toBeInTheDocument();
  });

  /** Closes the card with a reply on its way. */
  const closeWhileSending = async ({ api, unmount }: Awaited<ReturnType<typeof openCard>>) => {
    await screen.findByText('reply 2');
    api.holdSends = true;
    await userEvent.type(field(), 'mine{Enter}');
    await waitFor(() => {
      expect(api.heldSends).toHaveLength(1);
    });
    unmount();
  };

  it.each([
    ['online', 404, 'channel.not_found'],
    ['offline', 404, 'channel.not_found'],
    ['online', 403, 'channel.forbidden'],
    ['offline', 403, 'channel.forbidden'],
  ] as const)(
    'shows nothing of the message again when a reply is refused after the close: %s, %i',
    async (network, status, code) => {
      const opened = await openCard(undefined, (server) => {
        server.refuseSend = () => refusal(status, code);
      });
      const { api, queryClient } = opened;
      await closeWhileSending(opened);
      if (network === 'offline') onlineManager.setOnline(false);
      api.holdTasks = true;
      await release(api.heldSends);
      await settle();
      await reopen(queryClient);
      expect(screen.queryByText('Source preview')).toBeNull();
      expect(within(block()).getByText(LOST_CHANNEL)).toBeInTheDocument();
      expect(screen.queryByRole('textbox', { name: 'Reply to the discussion' })).toBeNull();
      await settle();
      expect(screen.queryByText('Source preview')).toBeNull();
      // The next read of the task says that it may be shown.
      onlineManager.setOnline(true);
      await release(api.heldTasks);
      expect(await screen.findByText('Source preview')).toBeInTheDocument();
    },
  );

  it.each([
    ['429', 429, 'rate_limit.exceeded'],
    ['500', 500, 'server.internal'],
    ['refusal of the account', 403, 'auth.email_not_verified'],
    ['channel closed to replies', 403, 'message.send_forbidden'],
  ])('keeps the message after a late %s', async (_, status, code) => {
    const opened = await openCard(undefined, (server) => {
      server.refuseSend = () => refusal(status, code);
    });
    await closeWhileSending(opened);
    opened.api.holdTasks = true;
    await release(opened.api.heldSends);
    await settle();
    await reopen(opened.queryClient);
    expect(screen.getByText('Source preview')).toBeInTheDocument();
  });

  it('keeps the message when the thread was read after the refused reply had left', async () => {
    const opened = await openCard(undefined, (server) => {
      server.refuseSend = () => refusal(404, 'channel.not_found');
    });
    const { api, queryClient } = opened;
    await closeWhileSending(opened);
    const second = await reopen(queryClient);
    await screen.findByText('reply 2');
    second.unmount();
    api.holdTasks = true;
    await release(api.heldSends);
    await settle();
    await reopen(queryClient);
    expect(screen.getByText('Source preview')).toBeInTheDocument();
  });

  it.each(['open', 'closed'])(
    'asks once more when the refusal is older than what is shown, the card %s',
    async (state) => {
      const opened = await openCard(undefined, (server) => {
        server.refuseSend = () => refusal(404, 'channel.not_found');
      });
      const { api, emit, queryClient, unmount } = opened;
      await screen.findByText('reply 2');
      api.holdSends = true;
      await userEvent.type(field(), 'mine{Enter}');
      await waitFor(() => {
        expect(api.heldSends).toHaveLength(1);
      });
      api.stored = [reply(1), reply(2), reply(3)];
      await emit('connect');
      await screen.findByText('reply 3');
      // Lost after that read: only another one can tell.
      api.refuse = () => refusal(404, 'channel.not_found');
      api.task = { ...task, sourceMessage: NO_SOURCE, thread: NO_THREAD };
      const { taskReads } = api;
      const reads = api.reads.length;
      if (state === 'closed') unmount();
      await release(api.heldSends);
      await waitFor(() => {
        expect(api.taskReads).toBeGreaterThan(taskReads);
      });
      await waitFor(() => {
        expect(queryClient.isFetching()).toBe(0);
      });
      await settle();
      if (state === 'closed') {
        expect([api.reads.length, api.taskReads]).toEqual([reads, taskReads + 1]);
        await reopen(queryClient);
      } else expect(api.reads.length).toBeLessThanOrEqual(reads + 1);
      expect(screen.queryByText('Source preview')).toBeNull();
      expect(bodies()).toEqual([]);
      expect(within(block()).getByText(LOST_CHANNEL)).toBeInTheDocument();
    },
  );

  it('asks once the connection is back when such a refusal is heard offline', async () => {
    const opened = await openCard(undefined, (server) => {
      server.refuseSend = () => refusal(404, 'channel.not_found');
    });
    const { api, queryClient } = opened;
    await closeWhileSending(opened);
    const second = await reopen(queryClient);
    await screen.findByText('reply 2');
    second.unmount();
    // Another page of the app: the client goes on following the network.
    const page = renderWithApi(<p>Another page</p>, { queryClient });
    api.task = { ...task, sourceMessage: NO_SOURCE, thread: NO_THREAD };
    const { taskReads } = api;
    onlineManager.setOnline(false);
    await release(api.heldSends);
    await settle();
    expect(api.taskReads).toBe(taskReads);
    onlineManager.setOnline(true);
    await waitFor(() => {
      expect(api.taskReads).toBe(taskReads + 1);
    });
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    await settle();
    page.unmount();
    await reopen(queryClient);
    expect(screen.queryByText('Source preview')).toBeNull();
    expect(api.taskReads).toBe(taskReads + 1);
  });

  it('counts a read by when it was asked for, not by when it was answered', async () => {
    const opened = await openCard(undefined, (server) => {
      server.refuseSend = () => refusal(404, 'channel.not_found');
    });
    const { api, emit, queryClient, unmount } = opened;
    await screen.findByText('reply 2');
    api.stored = [reply(1), reply(2), reply(3)];
    api.holdReads = true;
    await emit('connect');
    await waitFor(() => {
      expect(api.heldReads).toHaveLength(1);
    });
    api.holdSends = true;
    await userEvent.type(field(), 'mine{Enter}');
    await waitFor(() => {
      expect(api.heldSends).toHaveLength(1);
    });
    await release(api.heldReads);
    await screen.findByText('reply 3');
    unmount();
    // Nothing but the refusal itself may tell.
    onlineManager.setOnline(false);
    await release(api.heldSends);
    await settle();
    await reopen(queryClient);
    expect(screen.queryByText('Source preview')).toBeNull();
  });

  it('takes a refusal also once the draft is gone with the channel, not with the session', async () => {
    const opened = await openCard(undefined, (server) => {
      server.refuseSend = () => refusal(404, 'channel.not_found');
    });
    const { api, queryClient } = opened;
    await closeWhileSending(opened);
    api.holdTasks = true;
    dropDiscussionDrafts(CHANNEL);
    await release(api.heldSends);
    await settle();
    const second = await reopen(queryClient);
    expect(screen.queryByText('Source preview')).toBeNull();
    await release(api.heldTasks);
    await userEvent.click(await screen.findByRole('button', { name: 'Show the discussion' }));
    await screen.findByText('reply 2');
    api.holdTasks = false;
    await userEvent.type(field(), 'again{Enter}');
    await waitFor(() => {
      expect(api.heldSends).toHaveLength(2);
    });
    second.unmount();
    // Another session: its card is not the business of this answer.
    sessionStore.setState({ accessToken: undefined });
    sessionStore.setState({ accessToken: 'next' });
    api.holdTasks = true;
    await release(api.heldSends, 1);
    await settle();
    await reopen(queryClient);
    expect(screen.getByText('Source preview')).toBeInTheDocument();
  });

  it.each(Array.from({ length: 30 }, (_, seed) => seed + 1))(
    'shows nothing between a late refusal and the next read of the task: order %i',
    async (seed) => {
      const random = randomOf(seed);
      const { api, queryClient, ...first } = await openCard();
      await screen.findByText('reply 2');
      let view: { unmount: () => void } | null = first;
      let hasAccess = true;
      /** Orders what the api was asked. */
      let order = 0;
      let threadReadAt = 0;
      let taskReadAt = 0;
      /** When the last refusal that counts was heard; 0 when the task was read since. */
      let refusedAt = 0;
      const onTheWay: { at: number; isRefused: boolean }[] = [];
      Object.defineProperty(api, 'task', {
        get: () => {
          order += 1;
          if (hasAccess) taskReadAt = order;
          return hasAccess ? task : { ...task, sourceMessage: NO_SOURCE, thread: NO_THREAD };
        },
      });
      const refuse = () => (hasAccess ? null : refusal(404, 'channel.not_found'));
      api.refuse = () => {
        order += 1;
        if (hasAccess) threadReadAt = order;
        return refuse();
      };
      api.refuseSend = () => {
        order += 1;
        onTheWay.push({ at: order, isRefused: !hasAccess });
        return hasAccess ? refusal(429, 'rate_limit.exceeded') : refusal(404, 'channel.not_found');
      };
      api.holdSends = true;
      let answered = 0;
      let isKnownLost = false;
      const log: string[] = [];
      const actions = [
        ...(['open', 'open', 'open', 'close', 'send', 'answer', 'answer', 'answer'] as const),
        ...(['send and close', 'send and close', 'send and close'] as const),
        ...(['access', 'access', 'network'] as const),
      ];
      for (let step = 0; step < 40; step += 1) {
        const action = actions[random(actions.length)]!;
        log.push(action);
        if (action === 'open' && !view) view = await reopen(queryClient);
        else if (action === 'close') {
          view?.unmount();
          view = null;
        } else if (action === 'send' || action === 'send and close') {
          const text = screen.queryByRole('textbox', { name: 'Reply to the discussion' });
          if (text && !text.hasAttribute('readonly')) {
            fireEvent.change(text, { target: { value: `text ${String(step)}` } });
            const count = onTheWay.length;
            const isSent = screen.queryByText('reply 2') !== null;
            fireEvent.keyDown(text, { key: 'Enter' });
            if (isSent) {
              await waitFor(() => {
                expect(onTheWay, log.join(' ')).toHaveLength(count + 1);
              });
            }
          }
          if (action === 'send and close') {
            view?.unmount();
            view = null;
          }
        } else if (action === 'answer' && api.heldSends.length > answered) {
          const one = onTheWay[answered]!;
          api.heldSends[answered]!();
          answered += 1;
          if (one.isRefused && threadReadAt < one.at) {
            order += 1;
            refusedAt = order;
          }
          // Whatever it is older than, it is asked about.
          if (one.isRefused && !hasAccess && onlineManager.isOnline()) isKnownLost = true;
        } else if (action === 'access') {
          hasAccess = !hasAccess;
          isKnownLost = false;
        } else if (action === 'network') {
          onlineManager.setOnline(!onlineManager.isOnline());
        }
        await settle(15);
        if (isKnownLost) {
          await waitFor(() => {
            expect(screen.queryByText('Source preview'), log.join(' ')).toBeNull();
            expect(bodies(), log.join(' ')).toEqual([]);
          });
        }
        if (view && refusedAt > taskReadAt) {
          expect(screen.queryByText('Source preview'), log.join(' ')).toBeNull();
          expect(bodies(), log.join(' ')).toEqual([]);
        }
      }
      view?.unmount();
      hasAccess = true;
      onlineManager.setOnline(true);
      await queryClient.invalidateQueries();
      await reopen(queryClient);
      expect(await screen.findByText('Source preview')).toBeInTheDocument();
      for (const held of api.heldSends.slice(answered)) held();
      await settle();
    },
    20_000,
  );

  it('ignores the answer of a read that was asked before a refused reply', async () => {
    const { api, emit, queryClient } = await openCard();
    await screen.findByText('reply 2');
    await userEvent.type(field(), 'mine');
    api.holdReads = true;
    api.holdTasks = true;
    await emit('connect');
    await waitFor(() => {
      expect(api.heldReads).toHaveLength(1);
    });
    api.refuseSend = () => refusal(404, 'channel.not_found');
    await userEvent.type(field(), '{Enter}');
    await within(block()).findByText(LOST_CHANNEL);
    await release(api.heldReads);
    await settle();
    expectNothingShown();
    expect(queryClient.getQueryData(['task-thread', CHANNEL, ROOT]) ?? null).toBeNull();
    expect(field()).toHaveValue('mine');
    // The line above the field says it already.
    expect(screen.queryByText('The reply was not sent')).toBeNull();
  });

  it('keeps the thread when the refusal of a reply is older than what is shown', async () => {
    const { api, emit } = await openCard();
    await screen.findByText('reply 2');
    api.holdSends = true;
    api.refuseSend = () => refusal(404, 'channel.not_found');
    await userEvent.type(field(), 'mine{Enter}');
    await waitFor(() => {
      expect(api.heldSends).toHaveLength(1);
    });
    api.stored = [reply(1), reply(2), reply(3)];
    await emit('connect');
    await screen.findByText('reply 3');
    await release(api.heldSends);
    expect(await screen.findByText('The reply was not sent')).toBeInTheDocument();
    expect(bodies()).toHaveLength(4);
    // Asked once more, with what is shown left alone.
    await settle();
    expect(api.reads).toEqual([0, 0, 0]);
    expect(bodies()).toHaveLength(4);
    expect(screen.getByText('Source preview')).toBeInTheDocument();
    expect(field()).toHaveValue('mine');
  });

  it('reads a thread that may still be read after channel:removed again before it shows it', async () => {
    const { api, emit } = await openCard();
    await screen.findByText('reply 2');
    api.holdReads = true;
    api.holdTasks = true;
    await emit(CHANNEL_REMOVED_EVENT, { channelIds: [CHANNEL] });
    await within(block()).findByText(LOST_CHANNEL);
    expectNothingShown();
    await release(api.heldTasks);
    await waitFor(() => {
      expect(api.heldReads).toHaveLength(1);
    });
    await settle();
    expect(bodies()).toEqual([]);
    await release(api.heldReads);
    expect(await screen.findByText('reply 2')).toBeInTheDocument();
  });

  // The next two: the thread is offered again before the timer that clears its entry.
  it('reads the thread anew when it is offered again at once', async () => {
    const { api } = setUp();
    const card = (readable: boolean) => (
      <TaskDiscussion workspaceSlug="alpha" thread={readable ? thread : { readable: false }} />
    );
    const { rerender } = renderWithApi(card(true));
    await screen.findByText('reply 2');
    api.holdReads = true;
    rerender(card(false));
    rerender(card(true));
    expect(bodies()).toEqual([]);
    await release(api.heldReads);
    expect(await screen.findByText('reply 2')).toBeInTheDocument();
    expect(api.reads).toEqual([0, 0]);
  });

  it('reads a refused thread once more when the task offers it again at once', async () => {
    const { api } = setUp();
    api.refuse = () => refusal(404, 'channel.not_found');
    // No task in the cache: there is nothing to wait for after the refusal.
    renderWithApi(<TaskDiscussion workspaceSlug="alpha" thread={thread} />);
    await waitFor(() => {
      expect(api.reads).toEqual([0, 0]);
    });
    expect(await within(block()).findByRole('button', { name: 'Check again' })).toBeInTheDocument();
    await settle();
    expect(api.reads).toEqual([0, 0]);
  });

  it.each(['cleared', 'kept'])(
    'does not ask for ever when the read after a refusal fails, the entry %s',
    async (entry) => {
      const { api } = setUp();
      let count = 0;
      api.refuse = () => {
        count += 1;
        return count === 1
          ? refusal(404, 'channel.not_found')
          : new HttpResponse(null, { status: 500 });
      };
      const { queryClient } = renderWithApi(
        <TaskDiscussion workspaceSlug="alpha" thread={thread} />,
      );
      if (entry === 'kept') {
        // Something else holds the entry, so the refusal stays in it when the card lets it go.
        const queryKey = ['task-thread', CHANNEL, ROOT];
        expect(queryClient.getQueryState(queryKey)).toBeDefined();
        const holder = new QueryObserver(queryClient, { queryKey, enabled: false });
        onTestFinished(holder.subscribe(() => undefined));
      }
      // Not held, the entry goes in a timer of its own: before or after the next read is asked for.
      const check = await within(block()).findByRole('button', {
        name: entry === 'kept' ? 'Check again' : /^(Check again|Retry)$/,
      });
      await settle();
      expect(api.reads).toEqual([0, 0]);
      api.refuse = null;
      await userEvent.click(check);
      expect(await screen.findByText('reply 2')).toBeInTheDocument();
    },
  );

  it('goes with channel:removed at once and keeps the unsent text', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(140);
    const { api, emit } = await openCard();
    await screen.findByText('reply 2');
    await userEvent.type(field(), 'unsent');
    api.task = { ...task, sourceMessage: NO_SOURCE, thread: NO_THREAD };
    await emit(CHANNEL_REMOVED_EVENT, { channelIds: [CHANNEL] });
    await within(block()).findByText(LOST_CHANNEL);
    expectNothingShown();
    expect(field()).toHaveValue('unsent');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    // What stands below the source message does not move up.
    expect(screen.getByRole('region', { name: 'Source message' })).toHaveStyle({
      minHeight: '140px',
    });
  });

  it.each([
    ['a 500', () => new HttpResponse(null, { status: 500 })],
    ['a 429', () => refusal(429, 'rate_limit.exceeded')],
    ['a refusal of the account', () => refusal(403, 'auth.email_not_verified')],
    ['a lost connection', () => HttpResponse.error()],
  ])('keeps what is shown after %s', async (_name, answer) => {
    const { api, emit } = await openCard();
    await screen.findByText('reply 2');
    api.refuse = answer;
    await emit('connect');
    await waitFor(() => {
      expect(api.reads.length).toBeGreaterThan(1);
    });
    await settle();
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2']);
    api.refuse = null;
    api.stored = [reply(1), reply(2), reply(3)];
    await emit('connect');
    expect(await screen.findByText('reply 3')).toBeInTheDocument();
  });

  it('shows nothing of an answer that comes after the session has changed', async () => {
    const { api } = await openCard(undefined, (server) => {
      server.holdReads = true;
    });
    await waitFor(() => {
      expect(api.heldReads).toHaveLength(1);
    });
    act(() => {
      sessionStore.setState({ accessToken: undefined });
    });
    await release(api.heldReads);
    await settle();
    expect(bodies()).toEqual([]);
  });

  it('ignores the answer to a reply after the session has changed', async () => {
    const { api } = await openCard();
    await screen.findByText('reply 2');
    api.holdSends = true;
    await userEvent.type(field(), 'mine{Enter}');
    await waitFor(() => {
      expect(api.heldSends).toHaveLength(1);
    });
    act(() => {
      sessionStore.setState({ accessToken: undefined });
    });
    await release(api.heldSends);
    await settle();
    expect(bodies()).toEqual(['Shall we launch?', 'reply 1', 'reply 2']);
    // The text went with the session.
    expect(field()).toHaveValue('');
  });
});
