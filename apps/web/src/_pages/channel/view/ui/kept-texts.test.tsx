import type { ReactNode } from 'react';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { onlineManager } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { VirtuosoMockContext } from 'react-virtuoso';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  onTestFinished,
  vi,
} from 'vitest';
import { createStore } from 'zustand';
import {
  MESSAGE_BODY_MAX_LENGTH,
  type MessageResponse,
  type ScheduledMessageResponse,
  type ThreadReplyResponse,
} from '@app/contracts';
import { applyChannelRemoved } from '@/entities/channel';
import type { VoiceRoomStore } from '@/features/voice-room';
import {
  createQueryClient,
  getChannelGetByIdQueryKey,
  getConnectionState,
  getScheduledMessagesListQueryKey,
  getSessionStamp,
  getSocket,
  sessionStore,
  signOut,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, startTestSession } from '@/shared/lib/testing';
import * as toastModule from '@/shared/ui/toast';
import { resetComposerDrafts } from '../model/composer-drafts';
import { eraseKeptTexts, getMessageEdit, nextKeptId, setScheduledEdit } from '../model/kept-texts';
import { messagesQueryKey } from '../model/messages';
import { closeThread, openThread, threadQueryKey } from '../model/thread';
import { CallSummary } from './call-summary';
import { ChannelView } from './channel-view';
import { ScheduledMessagesPanel } from './scheduled-messages-panel';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

// The whole test, with the wait for a slow first load in it.
vi.setConfig({ testTimeout: 30_000 });

const A = '00000000-0000-7000-8000-00000000000a';
const B = '00000000-0000-7000-8000-00000000000b';
const ME = '00000000-0000-7000-8000-000000000004';
const ANN = '00000000-0000-7000-8000-0000000000aa';
const ROOT = '00000000-0000-7000-8000-0000000000f1';
const SCHEDULED = '019a8f00-0000-7000-8000-0000000000aa';
const KEY = '019a8f00-0000-7000-8000-0000000000dd';

const refusal = (statusCode: number, code: string) =>
  HttpResponse.json({ statusCode, code, message: code, error: code }, { status: statusCode });

function message(channelId: string, seq: number, body: string): MessageResponse {
  return {
    id: `1000000${channelId.at(-1) ?? ''}-0000-7000-8000-00000000000${String(seq)}`,
    seq: String(seq),
    channelId,
    authorId: ME,
    clientMsgId: `2000000${channelId.at(-1) ?? ''}-0000-7000-8000-00000000000${String(seq)}`,
    body,
    createdAt: '2026-12-10T10:00:00.000Z',
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  };
}

const reply: ThreadReplyResponse = {
  ...message(A, 9, 'my reply'),
  parentId: ROOT,
  threadSeq: 1,
};

function scheduled(overrides: Partial<ScheduledMessageResponse> = {}): ScheduledMessageResponse {
  return {
    id: SCHEDULED,
    channelId: A,
    clientMsgId: KEY,
    body: 'good morning',
    sendAt: '2099-12-11T06:00:00.000Z',
    status: 'pending',
    failureCode: null,
    createdAt: '2026-12-10T18:00:00.000Z',
    ...overrides,
  };
}

/** What the server has; a test changes it, or answers with `patch` and `patchReply` itself. */
let db: {
  feeds: Record<string, MessageResponse[]>;
  lost: Set<string>;
  archived: Set<string>;
  scheduled: ScheduledMessageResponse[];
  reply: ThreadReplyResponse;
  /** The reads that get no answer: of the scheduled list, of the thread, of a channel. */
  down: Set<'scheduled' | 'thread' | 'channel'>;
};
interface Sent {
  body: string;
  version: number;
}
let sent: Sent[];
let patch: (data: Sent) => Response | undefined | Promise<Response | undefined>;
let toasts: MockInstance<typeof toastModule.toast>;

const own = (channelId = A) => db.feeds[channelId]!.find(({ seq }) => seq === '1')!;

/** Stores an edit of the first message of A as the server does. */
function store(body: string) {
  const current = own();
  Object.assign(current, { body, version: current.version + 1, editedAt: current.createdAt });
}

beforeEach(() => {
  startTestSession();
  resetComposerDrafts();
  window.history.replaceState(null, '', `/workspaces/team/channels/${A}`);
  (Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
  toasts = vi.spyOn(toastModule, 'toast');
  sent = [];
  patch = () => undefined;
  db = {
    feeds: {
      [A]: [message(A, 1, `hi <@${ANN}>`), message(A, 2, 'later in A')],
      [B]: [message(B, 1, 'in B')],
    },
    lost: new Set(),
    archived: new Set(),
    scheduled: [],
    reply,
    down: new Set(),
  };
  server.use(
    http.get('*/api/auth/me', () => HttpResponse.json({ id: ME, name: 'Me', email: 'm@e.com' })),
    http.get('*/api/workspaces/:slug/members', () =>
      HttpResponse.json([
        { userId: ME, name: 'Me', role: 'MEMBER' },
        { userId: ANN, name: 'Ann', role: 'MEMBER' },
      ]),
    ),
    http.get<{ id: string }>('*/api/workspaces/:slug/channels/:id', ({ params }) => {
      if (db.down.has('channel')) return HttpResponse.error();
      return db.lost.has(params.id)
        ? refusal(404, 'channel.not_found')
        : HttpResponse.json({
            id: params.id,
            name: params.id === A ? 'alpha' : 'beta',
            description: '',
            type: 'PUBLIC',
            projectKey: 'WEB',
            archivedAt: db.archived.has(params.id) ? '2026-12-10T10:00:00.000Z' : null,
            canManageChannel: false,
          });
    }),
    http.get<{ id: string }>('*/api/channels/:id/messages', ({ params, request }) => {
      if (db.lost.has(params.id)) return refusal(404, 'channel.not_found');
      const after = new URL(request.url).searchParams.get('afterSeq');
      const all = db.feeds[params.id] ?? [];
      const messages = after === null ? all : all.filter(({ seq }) => Number(seq) > Number(after));
      return HttpResponse.json({ messages: messages.map((item) => ({ ...item })), hasMore: false });
    }),
    http.patch('*/api/channels/:id/messages/:messageId', async ({ request }) => {
      const data = (await request.json()) as Sent;
      sent.push(data);
      const answer = await patch(data);
      if (answer) return answer;
      if (data.version !== own().version) return refusal(409, 'message.version_conflict');
      store(data.body);
      return HttpResponse.json(own());
    }),
    http.get('*/api/channels/:id/messages/:rootId/replies', () =>
      db.down.has('thread')
        ? HttpResponse.error()
        : HttpResponse.json({
            root: { ...message(A, 8, 'root'), id: ROOT },
            replies: [db.reply],
            hasMore: false,
          }),
    ),
    http.patch('*/api/channels/:id/messages/:rootId/replies/:replyId', async ({ request }) => {
      const data = (await request.json()) as Sent;
      sent.push(data);
      const answer = await patch(data);
      return answer ?? HttpResponse.json({ ...reply, body: data.body, version: 2 });
    }),
    http.get('*/api/scheduled-messages', ({ request }) => {
      if (db.down.has('scheduled')) return HttpResponse.error();
      const id = new URL(request.url).searchParams.get('channelId');
      return HttpResponse.json({
        scheduledMessages: db.scheduled.filter(({ channelId }) => channelId === id),
      });
    }),
    http.patch('*/api/scheduled-messages/:id', async ({ request }) => {
      const data = (await request.json()) as Sent;
      sent.push(data);
      const answer = await patch(data);
      if (answer) return answer;
      db.scheduled = db.scheduled.map((item) => ({ ...item, body: data.body }));
      return HttpResponse.json(db.scheduled[0]);
    }),
  );
});

afterEach(() => {
  act(() => {
    closeThread();
  });
  toasts.mockRestore();
});

/** The page of one channel. Keyed: another channel in the address is another page (Next.js). */
const page = (channelId: string) => (
  <VirtuosoMockContext value={{ viewportHeight: 300, itemHeight: 60 }}>
    <ChannelView key={channelId} workspaceSlug="team" channelId={channelId} />
  </VirtuosoMockContext>
);

function openApp(ui: (channelId: string) => ReactNode = page) {
  const user = userEvent.setup();
  const view = renderWithApi(<>{ui(A)}</>);
  const goTo = (channelId: string) => {
    view.rerender(<>{ui(channelId)}</>);
  };
  return { user, goTo, ...view };
}

async function enter(goTo: (channelId: string) => void, channelId: string) {
  goTo(channelId);
  await screen.findByRole('heading', { level: 1, name: channelId === A ? 'alpha' : 'beta' });
  await screen.findByText(channelId === A ? 'later in A' : 'in B');
}

/** Rows of the virtual list are `visibility: hidden` in jsdom and have no accessible name there. */
const feedButton = (name: string, container: HTMLElement = document.body) =>
  [...container.querySelectorAll('button')].find(
    (button) => (button.getAttribute('aria-label') ?? button.textContent.trim()) === name,
  )!;

const editor = () => screen.queryByLabelText<HTMLTextAreaElement>('Edit message');
/** jsdom has no layout: a long text scrolls in a box of its own, which Save and Cancel are not in. */
function expectActionsInReach() {
  const fields = editor()!.closest<HTMLElement>('.overflow-y-auto')!;
  expect(fields.parentElement!.className).toContain('max-h-');
  expect(within(fields).queryByRole('button')).toBeNull();
  for (const name of ['Save', 'Cancel']) {
    expect(within(fields.parentElement!).getByRole('button', { name })).toBeInTheDocument();
  }
}
/** Two clicks before the screen shows what the first one did. */
const clickTwice = (button: HTMLElement) => {
  act(() => {
    button.click();
    button.click();
  });
};
const titles = () => toasts.mock.calls.map(([input]) => input.title);
const settled = (queryClient: ReturnType<typeof createQueryClient>) =>
  act(async () => {
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

/**
 * The first page of the file takes several times as long as the later ones (it also loads and compiles
 * what they reuse), more than the usual second on a busy machine.
 */
const firstLoad = () => screen.findByText('later in A', undefined, { timeout: 20_000 });

/** Opens the editor of the first message of A and types into it. */
async function editFirst(user: ReturnType<typeof userEvent.setup>, typed = ' typed') {
  await firstLoad();
  const row = document.querySelector<HTMLElement>(`[data-message-id="${own().id}"]`)!;
  await waitFor(() => {
    expect(row).toHaveTextContent('@Ann');
  });
  await user.click(feedButton('Message actions', row));
  await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
  await user.type(editor()!, typed);
}

/** The server tells that the access to A is gone; `db` still has it, as when it is given back. */
async function loseAccess(queryClient: ReturnType<typeof createQueryClient>) {
  await act(() => applyChannelRemoved(queryClient, { channelIds: [A] }));
}

/** The socket is connected again: what it could not tell meanwhile is read. */
async function reconnect(queryClient: ReturnType<typeof createQueryClient>) {
  await act(async () => {
    for (const listener of getSocket().listeners('connect')) listener();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
  });
}

/** The browser has lost the network: no request gets through, and the caller may wait for it. */
function goOffline() {
  onlineManager.setOnline(false);
  onTestFinished(() => {
    onlineManager.setOnline(true);
  });
  db.down.add('scheduled');
  patch = () => HttpResponse.error();
}

/** The network is back, and nothing is sent by itself. */
async function sendsNothingOnReturn() {
  const before = sent.length;
  db.down.clear();
  patch = () => undefined;
  await act(async () => {
    onlineManager.setOnline(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(sent).toHaveLength(before);
}

/** An answer the test gives when it wants to. */
function held() {
  let answer: (response?: Response) => void = () => undefined;
  const response = new Promise<Response | undefined>((resolve) => {
    answer = resolve;
  });
  return { response, answer };
}

describe('an open edit of a message', () => {
  it('is offered again on return, under the feed and without the focus', async () => {
    const { user, goTo } = openApp();
    await editFirst(user);

    await enter(goTo, B);
    expect(editor()).toBeNull();
    // From the first render on: nothing jumps when the feed comes.
    goTo(A);
    await screen.findByRole('heading', { level: 1, name: 'alpha' });
    expect(editor()).toHaveValue('hi @Ann typed');
    expect(editor()).not.toHaveFocus();
    await screen.findByText('later in A');
    expect(screen.getAllByLabelText('Edit message')).toHaveLength(1);
    expect(editor()!.closest('[role="log"]')).toBeNull();
    expectActionsInReach();

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(editor()).toBeNull();
    });
    expect(sent).toEqual([{ body: `hi <@${ANN}> typed`, version: 1 }]);
    expect(toasts).not.toHaveBeenCalled();
  });

  it('is offered also when its message is not on the loaded page', async () => {
    const { user, goTo } = openApp();
    await editFirst(user);
    await enter(goTo, B);
    db.feeds[A] = db.feeds[A]!.slice(1);

    await enter(goTo, A);

    expect(editor()).toHaveValue('hi @Ann typed');
  });

  it.each([
    ['refused', () => refusal(403, 'message.edit_forbidden'), 'Your edit was not saved'],
    ['lost', () => HttpResponse.error(), 'Could not confirm that your edit was saved'],
  ])('tells of a save that was %s after leaving, and keeps the text', async (_, answer, title) => {
    const { user, goTo, queryClient } = openApp();
    await editFirst(user);
    const save = held();
    patch = () => save.response;
    await user.click(feedButton('Save'));
    await enter(goTo, B);
    expect(toasts).not.toHaveBeenCalled();
    save.answer(answer());
    await settled(queryClient);

    expect(titles()).toEqual([title]);
    expect(toasts.mock.calls[0]![0].description).toContain('Your text is still there');
    await enter(goTo, A);
    expect(editor()).toHaveValue('hi @Ann typed');
    expect(editor()).toBeEnabled();
    expect(editor()).toHaveAttribute('aria-invalid', 'true');
  });

  it('says a failure in the editor only while it is on screen', async () => {
    const { user, queryClient } = openApp();
    await editFirst(user);
    patch = () => refusal(403, 'message.edit_forbidden');
    await user.click(feedButton('Save'));
    await settled(queryClient);

    expect(toasts).not.toHaveBeenCalled();
    expect(editor()).toHaveValue('hi @Ann typed');
  });

  it('goes with a save that succeeds after leaving, and an edit elsewhere stays', async () => {
    const { user, goTo, queryClient } = openApp();
    await editFirst(user);
    const save = held();
    patch = () => save.response;
    await user.click(feedButton('Save'));
    await enter(goTo, B);
    save.answer();
    await settled(queryClient);
    await enter(goTo, A);

    expect(editor()).toBeNull();
    expect(toasts).not.toHaveBeenCalled();
  });

  it('waits for the save under way on return and sends no second one', async () => {
    const { user, goTo, queryClient } = openApp();
    await editFirst(user);
    const save = held();
    patch = () => save.response;
    await user.click(feedButton('Save'));
    await enter(goTo, B);
    await enter(goTo, A);

    expect(editor()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    save.answer(refusal(403, 'message.edit_forbidden'));
    await settled(queryClient);
    // This visit has the editor: it says what happened.
    expect(toasts).not.toHaveBeenCalled();
    expect(editor()).toBeEnabled();
    expect(sent).toHaveLength(1);
  });

  it('never replaces a text saved elsewhere meanwhile without asking', async () => {
    const { user, goTo, queryClient } = openApp();
    await editFirst(user);
    const save = held();
    patch = () => save.response;
    await user.click(feedButton('Save'));
    await enter(goTo, B);
    store('newer words');
    save.answer();
    await settled(queryClient);
    expect(titles()).toEqual(['Your edit was not saved']);
    patch = () => undefined;

    await enter(goTo, A);
    const latest = await screen.findByRole('region', { name: 'Latest saved version' });
    expect(latest).toHaveTextContent('newer words');
    expect(own().body).toBe('newer words');
    await user.click(screen.getByRole('button', { name: 'Save my text over it' }));
    await waitFor(() => {
      expect(editor()).toBeNull();
    });
    expect(sent.at(-1)).toEqual({ body: `hi <@${ANN}> typed`, version: 2 });
  });

  it('knows its own text again after a lost answer', async () => {
    const { user, goTo, queryClient } = openApp();
    await editFirst(user);
    patch = ({ body }) => {
      store(body);
      return HttpResponse.error();
    };
    await user.click(feedButton('Save'));
    await enter(goTo, B);
    await settled(queryClient);
    patch = () => undefined;
    await enter(goTo, A);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(editor()).toBeNull();
    });
    expect(sent.map(({ version }) => version)).toEqual([1, 1]);
    expect(own().version).toBe(2);
  });

  it('closes when the message was deleted meanwhile, and gives the text back', async () => {
    const { user, goTo } = openApp();
    await editFirst(user);
    await enter(goTo, B);
    Object.assign(own(), { body: '', version: 2, deletedAt: '2026-12-10T11:00:00.000Z' });
    await enter(goTo, A);

    await waitFor(() => {
      expect(editor()).toBeNull();
    });
    expect(titles()).toEqual(['The message is no longer there, so your edit was closed']);
    const write = vi.spyOn(navigator.clipboard, 'writeText');
    act(() => {
      toasts.mock.calls[0]![0].action?.onClick();
    });
    expect(write).toHaveBeenCalledWith('hi @Ann typed');
    await waitFor(() => {
      expect(titles()).toContain('Text copied');
    });
  });

  it('is erased by Cancel', async () => {
    const { user, goTo } = openApp();
    await editFirst(user);
    await enter(goTo, B);
    await enter(goTo, A);

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(editor()).toBeNull();

    await enter(goTo, B);
    await enter(goTo, A);
    expect(editor()).toBeNull();
    expect(sent).toEqual([]);
  });

  it('stays in an archived channel, where a save says why it cannot be done', async () => {
    const { user, goTo } = openApp();
    await editFirst(user);
    await enter(goTo, B);
    db.archived.add(A);
    patch = () => refusal(403, 'message.edit_forbidden');
    await enter(goTo, A);

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(editor()).toHaveAttribute('aria-invalid', 'true');
    });
    expect(editor()).toHaveValue('hi @Ann typed');
  });

  it.each(['sign-out', 'expired session'])(
    'is erased by a %s, also during its save',
    async (end) => {
      const { user, goTo, queryClient } = openApp();
      await editFirst(user);
      const save = held();
      patch = () => save.response;
      await user.click(feedButton('Save'));
      await enter(goTo, B);
      await act(async () => {
        if (end === 'sign-out') await signOut();
        else sessionStore.setState({ accessToken: undefined });
      });
      save.answer(refusal(403, 'message.edit_forbidden'));
      await settled(queryClient);
      act(() => {
        startTestSession();
      });
      await enter(goTo, A);

      expect(editor()).toBeNull();
      expect(titles()).not.toContain('Your edit was not saved');
    },
  );

  it.each(['told at once', 'found out on return'])(
    'is erased with the access to the channel (%s) and does not come back with it',
    async (how) => {
      const { user, goTo, queryClient } = openApp();
      await editFirst(user);
      await enter(goTo, B);
      db.lost.add(A);
      if (how === 'told at once') {
        await act(() => applyChannelRemoved(queryClient, { channelIds: [A.toUpperCase()] }));
      } else {
        await act(() => queryClient.invalidateQueries());
        goTo(A);
        await screen.findByText(/not found/i);
        expect(editor()).toBeNull();
        await enter(goTo, B);
      }
      db.lost.delete(A);
      await act(() => queryClient.invalidateQueries());
      await enter(goTo, A);

      expect(editor()).toBeNull();
      expect(toasts).not.toHaveBeenCalled();
    },
  );

  it.each(['succeeds', 'fails'])(
    'hears nothing of the save of an edit erased with the access, which %s late',
    async (outcome) => {
      const { user, goTo, queryClient } = openApp();
      await editFirst(user, ' old');
      const save = held();
      patch = () => save.response;
      await user.click(feedButton('Save'));
      await enter(goTo, B);
      await loseAccess(queryClient);
      await enter(goTo, A);
      await editFirst(user, ' new');
      save.answer(
        outcome === 'fails'
          ? refusal(403, 'message.edit_forbidden')
          : HttpResponse.json({ ...own(), body: 'hi old', version: 2 }),
      );
      await settled(queryClient);

      expect(editor()).toHaveValue('hi @Ann new');
      expect(editor()).toBeEnabled();
      expect(editor()).not.toHaveAttribute('aria-invalid', 'true');
      expect(toasts).not.toHaveBeenCalled();
    },
  );

  it('does not tell of a failed save once the text is being saved again', async () => {
    const { user, goTo, queryClient } = openApp();
    await editFirst(user);
    // The read of the stored text after the conflict is slow.
    const read = held();
    server.use(
      http.get(`*/api/channels/${A}/messages`, async ({ request }) =>
        new URL(request.url).searchParams.get('limit') === '1' ? await read.response : undefined,
      ),
    );
    patch = () => refusal(409, 'message.version_conflict');
    await user.click(feedButton('Save'));
    await settled(queryClient);
    const second = held();
    patch = () => second.response;
    await user.click(feedButton('Save'));
    await enter(goTo, B);
    await act(async () => {
      read.answer(HttpResponse.json({ messages: [own()], hasMore: false }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(sent).toHaveLength(2);
    expect(toasts).not.toHaveBeenCalled();
    second.answer();
    await settled(queryClient);
  });

  it('gives the text back when its message is deleted here', async () => {
    const { user, goTo } = openApp();
    await editFirst(user);
    await enter(goTo, B);
    await enter(goTo, A);
    server.use(
      http.delete('*/api/channels/:id/messages/:messageId', () => {
        Object.assign(own(), { body: '', version: 2, deletedAt: '2026-12-10T11:00:00.000Z' });
        return HttpResponse.json(own());
      }),
    );
    const row = document.querySelector<HTMLElement>(`[data-message-id="${own().id}"]`)!;
    await user.click(feedButton('Message actions', row));
    await user.click(screen.getByRole('menuitem', { name: 'Delete' }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }),
    );

    await waitFor(() => {
      expect(editor()).toBeNull();
    });
    expect(titles()).toEqual(['The message is no longer there, so your edit was closed']);
  });

  it.each(['lost access', 'sign-out'])(
    'offers no text to copy any more after a %s',
    async (end) => {
      const { user, goTo, queryClient } = openApp();
      await editFirst(user);
      await enter(goTo, B);
      Object.assign(own(), { body: '', version: 2, deletedAt: '2026-12-10T11:00:00.000Z' });
      await enter(goTo, A);
      await waitFor(() => {
        expect(toasts).toHaveBeenCalledOnce();
      });
      const dismiss = vi.spyOn(toastModule, 'dismissToast');
      await act(async () => {
        if (end === 'sign-out') await signOut();
        else await applyChannelRemoved(queryClient, { channelIds: [A] });
      });

      expect(dismiss).toHaveBeenCalledWith(toasts.mock.results[0]!.value);
      // It is on screen for a moment more.
      const write = vi.spyOn(navigator.clipboard, 'writeText').mockClear();
      act(() => {
        toasts.mock.calls[0]![0].action?.onClick();
      });
      expect(write).not.toHaveBeenCalled();
      dismiss.mockRestore();
    },
  );

  it('offers no text to copy while a sign-out is under way', async () => {
    const { user, goTo } = openApp();
    await editFirst(user);
    await enter(goTo, B);
    Object.assign(own(), { body: '', version: 2, deletedAt: '2026-12-10T11:00:00.000Z' });
    await enter(goTo, A);
    await waitFor(() => {
      expect(toasts).toHaveBeenCalledOnce();
    });
    const logout = held();
    server.use(http.post('*/api/auth/logout', () => logout.response));
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockClear();
    const signedOut = signOut();
    act(() => {
      toasts.mock.calls[0]![0].action?.onClick();
    });

    expect(sessionStore.getState().accessToken).toBeDefined();
    expect(write).not.toHaveBeenCalled();
    logout.answer(HttpResponse.json({ ok: true }));
    await act(() => signedOut);
  });

  it('tells nothing of a conflict whose read ends while a sign-out is under way', async () => {
    const { user, goTo } = openApp();
    await editFirst(user);
    const [save, read, logout] = [held(), held(), held()];
    patch = () => save.response;
    await user.click(feedButton('Save'));
    await enter(goTo, B);
    let isRead = false;
    server.use(
      http.get(`*/api/channels/${A}/messages`, () => {
        isRead = true;
        return read.response;
      }),
      http.post('*/api/auth/logout', () => logout.response),
    );
    save.answer(refusal(409, 'message.version_conflict'));
    await waitFor(() => {
      expect(isRead).toBe(true);
    });
    const signedOut = signOut();
    await act(async () => {
      read.answer(HttpResponse.error());
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    expect(sessionStore.getState().accessToken).toBeDefined();
    expect(toasts).not.toHaveBeenCalled();
    logout.answer(HttpResponse.json({ ok: true }));
    await act(() => signedOut);
  });

  it('fails to save at once without a network, and is not sent later by itself', async () => {
    const { user } = openApp();
    await editFirst(user);
    goOffline();
    await user.click(feedButton('Save'));
    await waitFor(() => {
      expect(editor()).toHaveAttribute('aria-invalid', 'true');
    });

    expect(editor()).toBeEnabled();
    expect(editor()).toHaveValue('hi @Ann typed');
    await sendsNothingOnReturn();
  });

  it('shows what the newest read said when an older one of an earlier visit fails late', async () => {
    const { user, goTo, queryClient } = openApp();
    await editFirst(user);
    const older = held();
    const reads: string[] = [];
    server.use(
      http.get<{ id: string }>('*/api/channels/:id/messages', ({ request }) => {
        // The read of the one message after a conflict.
        if (new URL(request.url).searchParams.get('limit') !== '1') return undefined;
        reads.push('read');
        return reads.length === 1 ? older.response : undefined;
      }),
    );
    store('newer words');
    await user.click(feedButton('Save'));
    await waitFor(() => {
      expect(reads).toHaveLength(1);
    });
    await enter(goTo, B);
    await enter(goTo, A);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const latest = await screen.findByRole('region', { name: 'Latest saved version' });
    expect(latest).toHaveTextContent('newer words');
    older.answer(refusal(403, 'request.failed'));
    await settled(queryClient);
    await settled(queryClient);

    expect(within(latest).queryByRole('button', { name: /again|Retry/ })).toBeNull();
    expect(getMessageEdit(A)?.latestStatus).toBe('idle');
  });

  it('is asked for after a reconnect without holding the tab in "syncing"', async () => {
    const { user, goTo, queryClient } = openApp();
    await editFirst(user);
    await enter(goTo, B);
    const check = held();
    let isAsked = false;
    server.use(
      http.get<{ id: string }>('*/api/workspaces/:slug/channels/:id', ({ params }) => {
        if (params.id !== A) return undefined;
        isAsked = true;
        // Asked once by each query client of this file.
        return check.response.then((answer) => answer?.clone());
      }),
    );
    await act(async () => {
      for (const listener of getSocket().listeners('connect')) listener();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await waitFor(() => {
      expect(isAsked).toBe(true);
      expect(getConnectionState()).toBe('connected');
    });
    expect(getMessageEdit(A)).not.toBeNull();

    // Late, and it still counts.
    check.answer(refusal(404, 'channel.not_found'));
    await waitFor(() => {
      expect(getMessageEdit(A)).toBeNull();
    });
    await settled(queryClient);
  });

  it('is erased after a reconnect when the loss was not heard of', async () => {
    const { user, goTo, queryClient } = openApp();
    await editFirst(user);
    await enter(goTo, B);
    db.lost.add(A);
    await reconnect(queryClient);
    db.lost.delete(A);
    // As after a long time away: nothing of A is cached.
    queryClient.removeQueries({ queryKey: getChannelGetByIdQueryKey('team', A) });
    await enter(goTo, A);

    expect(editor()).toBeNull();
    expect(toasts).not.toHaveBeenCalled();
  });

  it.each(['is still there', 'gives no answer'])(
    'stays after a reconnect when its channel %s',
    async (state) => {
      const { user, goTo, queryClient } = openApp();
      await editFirst(user);
      await enter(goTo, B);
      if (state === 'gives no answer') db.down.add('channel');
      await reconnect(queryClient);
      db.down.clear();
      await enter(goTo, A);

      expect(editor()).toHaveValue('hi @Ann typed');
    },
  );

  it('shows the way over a text saved elsewhere before that text', async () => {
    const { user } = openApp();
    await editFirst(user);
    store('a very long text');
    await user.click(feedButton('Save'));
    const text = await screen.findByText('a very long text', { selector: 'section *' });
    const button = feedButton('Save my text over it');

    expect(button.compareDocumentPosition(text)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('is hidden while the feed is refused, and there again with it', async () => {
    const { user, goTo, queryClient } = openApp();
    await editFirst(user);
    await enter(goTo, B);
    await enter(goTo, A);
    const read = () =>
      act(() => queryClient.refetchQueries({ queryKey: messagesQueryKey(A) }).catch(() => null));
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    let refused = true;
    server.use(
      http.get(`*/api/channels/${A}/messages`, () =>
        refused ? refusal(404, 'channel.not_found') : undefined,
      ),
    );
    await read();
    await waitFor(() => {
      expect(editor()).toBeNull();
    });
    refused = false;
    await read();
    await waitFor(() => {
      expect(editor()).toHaveValue('hi @Ann typed');
    });
  });
});

describe('an open edit of a reply', () => {
  const thread = () => within(screen.getByRole('complementary', { name: 'Thread' }));
  const open = () => {
    act(() => {
      openThread(A, ROOT);
    });
  };

  async function editReply(user: ReturnType<typeof userEvent.setup>) {
    await firstLoad();
    open();
    const row = (await thread().findByText('my reply')).closest('article')!;
    await user.click(within(row).getByRole('button', { name: 'Message actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    await user.type(editor()!, ' typed');
  }

  it('is offered again when the thread is opened on return', async () => {
    const { user, goTo } = openApp();
    await editReply(user);
    await enter(goTo, B);
    await enter(goTo, A);
    expect(editor()).toBeNull();
    open();

    expect(await thread().findByLabelText('Edit message')).toHaveValue('my reply typed');
    // Its row may be on a page that is not loaded: the editor stands under the list.
    expect(editor()!.closest('[role="log"]')).toBeNull();
    expectActionsInReach();
    await user.click(thread().getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(editor()).toBeNull();
    });
    expect(sent).toEqual([{ body: 'my reply typed', version: 1 }]);
  });

  it('sends one save for two clicks in one frame', async () => {
    const { user, queryClient } = openApp();
    await editReply(user);
    clickTwice(thread().getByRole('button', { name: 'Save' }));
    await settled(queryClient);

    expect(sent).toHaveLength(1);
    expect(editor()).toBeNull();
  });

  it('hears nothing of the save of an edit cancelled before it', async () => {
    const { user, queryClient } = openApp();
    await editReply(user);
    const save = held();
    patch = () => save.response;
    await user.click(thread().getByRole('button', { name: 'Save' }));
    await user.click(thread().getByRole('button', { name: 'Cancel' }));
    await editReply(user);
    save.answer(refusal(403, 'message.edit_forbidden'));
    await settled(queryClient);

    expect(sent).toHaveLength(1);
    expect(editor()).toHaveValue('my reply typed');
    expect(thread().queryByRole('alert')).toBeNull();
    expect(toasts).not.toHaveBeenCalled();
  });

  it('is not moved to the version saved by an edit cancelled before it', async () => {
    const { user, queryClient } = openApp();
    await editReply(user);
    const save = held();
    patch = () => save.response;
    await user.click(thread().getByRole('button', { name: 'Save' }));
    await user.click(thread().getByRole('button', { name: 'Cancel' }));
    await editReply(user);
    save.answer();
    await settled(queryClient);
    expect(editor()).toHaveValue('my reply typed');
    patch = () => refusal(409, 'message.version_conflict');
    await user.type(editor()!, ' more');
    await user.click(thread().getByRole('button', { name: 'Save' }));
    await settled(queryClient);

    // The api can still tell that the reply has changed since this edit was opened.
    expect(sent.map(({ version }) => version)).toEqual([1, 1]);
    expect(editor()).toHaveValue('my reply typed more');
  });

  it('waits for its own save when an earlier one fails meanwhile', async () => {
    const { user, queryClient } = openApp();
    await editReply(user);
    const [first, second] = [held(), held()];
    patch = () => first.response;
    await user.click(thread().getByRole('button', { name: 'Save' }));
    await user.click(thread().getByRole('button', { name: 'Cancel' }));
    await editReply(user);
    patch = () => second.response;
    await user.click(thread().getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    await act(async () => {
      first.answer(refusal(403, 'message.edit_forbidden'));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(thread().queryByRole('alert')).toBeNull();
    await user.click(thread().getByRole('button', { name: 'Save' }));
    expect(sent).toHaveLength(2);
    second.answer();
    await settled(queryClient);
    expect(editor()).toBeNull();
  });

  it('is there while the thread is loading and when it could not be loaded', async () => {
    const { user, goTo, queryClient } = openApp();
    await editReply(user);
    await enter(goTo, B);
    queryClient.removeQueries({ queryKey: threadQueryKey(A, ROOT) });
    db.down.add('thread');
    await enter(goTo, A);
    open();
    expect(editor()).toHaveValue('my reply typed');
    await thread().findByRole('button', { name: 'Retry' });

    expect(editor()).toHaveValue('my reply typed');
    await user.click(thread().getByRole('button', { name: 'Cancel' }));
    expect(editor()).toBeNull();
  });

  it('tells of a save that fails after leaving, and keeps the text', async () => {
    const { user, goTo, queryClient } = openApp();
    await editReply(user);
    const save = held();
    patch = () => save.response;
    await user.click(thread().getByRole('button', { name: 'Save' }));
    await enter(goTo, B);
    save.answer(refusal(403, 'message.edit_forbidden'));
    await settled(queryClient);

    expect(titles()).toEqual(['Your edit was not saved']);
    await enter(goTo, A);
    open();
    expect(await thread().findByLabelText('Edit message')).toHaveValue('my reply typed');
  });

  it('knows its own text again after a lost answer', async () => {
    const { user, queryClient } = openApp();
    await editReply(user);
    patch = () => HttpResponse.error();
    await user.click(thread().getByRole('button', { name: 'Save' }));
    await settled(queryClient);
    expect(editor()).toHaveValue('my reply typed');
    // The event of the save has come.
    act(() => {
      queryClient.setQueryData(threadQueryKey(A, ROOT), {
        pages: [
          {
            root: { ...message(A, 8, 'root'), id: ROOT },
            replies: [{ ...reply, body: 'my reply typed', version: 2 }],
            hasMore: false,
          },
        ],
        pageParams: [0],
      });
    });
    patch = () => refusal(409, 'message.version_conflict');
    await user.click(thread().getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(editor()).toBeNull();
    });
  });

  const CLOSED = 'The message is no longer there, so your edit was closed';
  const tombstone = { ...reply, body: '', version: 2, deletedAt: '2026-12-10T11:00:00.000Z' };
  const showReplies = (
    queryClient: ReturnType<typeof createQueryClient>,
    replies: ThreadReplyResponse[],
  ) => {
    act(() => {
      queryClient.setQueryData(threadQueryKey(A, ROOT), {
        pages: [{ root: { ...message(A, 8, 'root'), id: ROOT }, replies, hasMore: false }],
        pageParams: [0],
      });
    });
  };

  it.each(['by another client', 'while away', 'found by the save', 'found by the save, away'])(
    'closes and gives the text back when its reply was deleted (%s)',
    async (how) => {
      const { user, goTo, queryClient } = openApp();
      await editReply(user);
      const save = held();
      patch = () => save.response;
      if (how === 'by another client') showReplies(queryClient, [tombstone]);
      if (how === 'while away') {
        await enter(goTo, B);
        db.reply = tombstone;
        queryClient.removeQueries({ queryKey: threadQueryKey(A, ROOT) });
        await enter(goTo, A);
        open();
      }
      if (how.startsWith('found by the save')) {
        await user.click(thread().getByRole('button', { name: 'Save' }));
        if (how.endsWith('away')) await enter(goTo, B);
        save.answer(refusal(404, 'message.not_found'));
      }
      await waitFor(() => {
        expect(titles()).toEqual([CLOSED]);
      });

      expect(editor()).toBeNull();
      const write = vi.spyOn(navigator.clipboard, 'writeText');
      act(() => {
        toasts.mock.calls[0]![0].action?.onClick();
      });
      expect(write).toHaveBeenCalledWith('my reply typed');
    },
  );

  it('gives the text back when its reply is deleted here', async () => {
    const { user, goTo } = openApp();
    await editReply(user);
    await enter(goTo, B);
    await enter(goTo, A);
    open();
    server.use(
      http.delete('*/api/channels/:id/messages/:rootId/replies/:replyId', () =>
        HttpResponse.json(tombstone),
      ),
    );
    const row = (await thread().findByText('my reply')).closest('article')!;
    await user.click(within(row).getByRole('button', { name: 'Message actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }),
    );

    await waitFor(() => {
      expect(titles()).toEqual([CLOSED]);
    });
    expect(editor()).toBeNull();
  });

  it('closes without a word when its text was not changed', async () => {
    const { user, queryClient } = openApp();
    await editReply(user);
    await user.clear(editor()!);
    await user.type(editor()!, 'my reply');
    showReplies(queryClient, [tombstone]);

    await waitFor(() => {
      expect(editor()).toBeNull();
    });
    expect(toasts).not.toHaveBeenCalled();
  });

  it('tells nothing of a save that fails while a sign-out is under way', async () => {
    const { user, goTo, queryClient } = openApp();
    await editReply(user);
    const [save, logout] = [held(), held()];
    patch = () => save.response;
    server.use(http.post('*/api/auth/logout', () => logout.response));
    await user.click(thread().getByRole('button', { name: 'Save' }));
    await enter(goTo, B);
    const signedOut = signOut();
    save.answer(refusal(404, 'message.not_found'));
    await settled(queryClient);

    expect(sessionStore.getState().accessToken).toBeDefined();
    expect(toasts).not.toHaveBeenCalled();
    logout.answer(HttpResponse.json({ ok: true }));
    await act(() => signedOut);
  });

  it('fails to save at once without a network, and is not sent later by itself', async () => {
    const { user, queryClient } = openApp();
    await editReply(user);
    goOffline();
    await user.click(thread().getByRole('button', { name: 'Save' }));
    await settled(queryClient);

    expect(await thread().findByRole('alert')).toBeInTheDocument();
    expect(editor()).toHaveValue('my reply typed');
    await sendsNothingOnReturn();
  });

  it('stays when another reply is deleted', async () => {
    const { user, queryClient } = openApp();
    await editReply(user);
    const other = { ...tombstone, id: reply.id.replace(/9$/, '7'), clientMsgId: B, threadSeq: 2 };
    showReplies(queryClient, [reply, other]);
    await settled(queryClient);

    expect(editor()).toHaveValue('my reply typed');
    expect(toasts).not.toHaveBeenCalled();
  });

  it.each(['Cancel', 'sign-out', 'lost access'])('is erased by %s', async (end) => {
    const { user, goTo, queryClient } = openApp();
    await editReply(user);
    if (end === 'Cancel') {
      await user.click(thread().getByRole('button', { name: 'Cancel' }));
    }
    await enter(goTo, B);
    if (end === 'sign-out') {
      await act(() => signOut());
      act(() => {
        startTestSession();
      });
    }
    if (end === 'lost access') {
      await act(() => applyChannelRemoved(queryClient, { channelIds: [A] }));
    }
    await enter(goTo, A);
    open();
    await thread().findByText('my reply');

    expect(editor()).toBeNull();
  });
});

describe('a call summary being written', () => {
  const inCall = createStore(() => ({
    status: 'connected',
    channelId: A,
  })) as unknown as VoiceRoomStore;
  const noCall = createStore(() => ({
    status: 'idle',
    channelId: null,
  })) as unknown as VoiceRoomStore;
  let voiceStore = inCall;
  let archived = false;
  const summary = (channelId: string) => (
    <CallSummary
      key={`call-${channelId}`}
      channelId={channelId}
      disabled={archived}
      voiceStore={voiceStore}
    />
  );
  const button = () => screen.queryByRole('button', { name: 'Write up agreements' });
  const field = () => screen.getByLabelText('What did you agree on?');

  beforeEach(() => {
    voiceStore = inCall;
    archived = false;
  });

  async function write() {
    const app = openApp(summary);
    await app.user.click(button()!);
    await app.user.type(field(), 'We ship');
    app.goTo(B);
    // Neither the button nor the text belongs to the other channel.
    expect(button()).toBeNull();
    return app;
  }

  it('is there on return, also when the call is over and the channel archived', async () => {
    const { user, goTo } = await write();
    voiceStore = noCall;
    archived = true;
    goTo(A);
    await user.click(button()!);

    expect(field()).toHaveValue('We ship');
    expect(screen.getByRole('button', { name: 'Post to channel' })).toBeDisabled();
  });

  it('is not touched by what comes of the one posted before it', async () => {
    const answer = held();
    server.use(http.post('*/api/channels/:id/messages', () => answer.response));
    const { user, goTo, queryClient } = await write();
    goTo(A);
    await user.click(button()!);
    await user.click(screen.getByRole('button', { name: 'Post to channel' }));
    await user.click(button()!);
    await user.type(field(), 'And another');
    answer.answer(refusal(403, 'message.send_forbidden'));
    await settled(queryClient);

    expect(field()).toHaveValue('And another');
  });

  it('is erased by Cancel', async () => {
    const { user, goTo } = await write();
    goTo(A);
    await user.click(button()!);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    goTo(B);
    voiceStore = noCall;
    goTo(A);
    expect(button()).toBeNull();
  });

  it('is erased with the session, in an open form too', async () => {
    const { user, goTo } = await write();
    goTo(A);
    await user.click(button()!);
    await act(() => signOut());

    expect(field()).toHaveValue('');
  });

  it('is erased with the access to the channel', async () => {
    // The page watches over the access: the form is shown beside it here, for its own voice store.
    voiceStore = noCall;
    const both = (channelId: string) => (
      <>
        {page(channelId)}
        {summary(channelId)}
      </>
    );
    voiceStore = inCall;
    const { user, goTo, queryClient } = openApp(both);
    await user.click(await screen.findByRole('button', { name: 'Write up agreements' }));
    await user.type(field(), 'We ship');
    await user.keyboard('{Escape}');
    voiceStore = noCall;
    await enter(goTo, B);
    await act(() => applyChannelRemoved(queryClient, { channelIds: [A] }));
    await enter(goTo, A);

    expect(button()).toBeNull();
  });
});

describe('an edit of a scheduled message', () => {
  const panel = (channelId: string) => (
    <ScheduledMessagesPanel key={channelId} workspaceSlug="team" channelId={channelId} />
  );
  const field = () => screen.queryByLabelText('Scheduled message text');
  const readList = (queryClient: ReturnType<typeof createQueryClient>) =>
    act(() =>
      queryClient.invalidateQueries({
        queryKey: getScheduledMessagesListQueryKey({ channelId: A }),
      }),
    );
  /** The message has come out: its row is in the feed. */
  const publish = (queryClient: ReturnType<typeof createQueryClient>) => {
    act(() => {
      queryClient.setQueryData(messagesQueryKey(A), {
        pages: [{ messages: [{ ...message(A, 3, 'x'), clientMsgId: KEY }], hasMore: false }],
        pageParams: [null],
      });
    });
  };

  async function startEdit(items = [scheduled()]) {
    db.scheduled = items;
    const app = openApp(panel);
    await app.user.click(await screen.findByRole('button', { name: /scheduled/ }));
    const row = (await screen.findByText('good morning')).closest('li')!;
    await app.user.click(within(row).getByRole('button', { name: 'Edit' }));
    await app.user.type(field()!, ' all');
    return app;
  }

  it('stays open when its time comes, with the text to copy', async () => {
    const { user, queryClient } = await startEdit();
    db.scheduled = [];
    await readList(queryClient);
    // Out of the list and not in the feed yet: it may also have been deleted.
    expect(await screen.findByText('No longer scheduled. Your text is here.')).toBeInTheDocument();
    publish(queryClient);
    expect(await screen.findByText('Already sent. Your text is here.')).toBeInTheDocument();
    expect(field()).toHaveValue('good morning all');
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();

    const write = vi.spyOn(navigator.clipboard, 'writeText');
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(write).toHaveBeenCalledWith('good morning all');
    expect(titles()).toEqual(['Text copied']);
    expect(field()).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Discard text' }));
    expect(field()).toBeNull();
    // Closed with its last row: the next scheduled message does not open the list by itself.
    db.scheduled = [scheduled({ id: SCHEDULED.replace('aa', 'bb'), clientMsgId: ANN })];
    await readList(queryClient);
    expect(await screen.findByRole('button', { name: '1 scheduled' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says it in Russian', async () => {
    db.scheduled = [scheduled()];
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(panel(A), { locale: 'ru' });
    await user.click(await screen.findByRole('button', { name: /запланированное/ }));
    await user.click(await screen.findByRole('button', { name: 'Изменить' }));
    db.scheduled = [];
    publish(queryClient);
    await readList(queryClient);

    expect(await screen.findByText('Уже отправлено, ваш текст здесь')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Скопировать' })).toBeInTheDocument();
  });

  it('keeps its place in the list, and the other rows theirs', async () => {
    const before = scheduled({ id: SCHEDULED.replace('aa', '01'), clientMsgId: A, body: 'first' });
    before.sendAt = '2099-12-10T06:00:00.000Z';
    const after = scheduled({ id: SCHEDULED.replace('aa', '02'), clientMsgId: B, body: 'last' });
    after.sendAt = '2099-12-12T06:00:00.000Z';
    const { queryClient } = await startEdit([before, scheduled(), after]);
    db.scheduled = [before, after];
    await readList(queryClient);
    await screen.findByText('No longer scheduled. Your text is here.');

    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(rows[0]).toHaveTextContent('first');
    expect(rows[1]).toContainElement(field());
    expect(rows[2]).toHaveTextContent('last');
  });

  it('is there after the list is closed and after another channel, sent meanwhile or not', async () => {
    const { user, goTo, queryClient } = await startEdit();
    await user.keyboard('{Escape}');
    goTo(B);
    goTo(A);
    await user.click(await screen.findByRole('button', { name: '1 scheduled' }));
    expect(field()).toHaveValue('good morning all');

    goTo(B);
    db.scheduled = [];
    await readList(queryClient);
    goTo(A);
    await user.click(await screen.findByRole('button', { name: 'Unsaved text' }));
    expect(field()).toHaveValue('good morning all');
  });

  it.each(['after a return', 'in the same visit'])(
    'reads the list anew before a save %s, and sends nothing for a message that has left it',
    async (when) => {
      const { user, goTo } = await startEdit();
      if (when === 'after a return') {
        goTo(B);
        goTo(A);
        await user.click(await screen.findByRole('button', { name: '1 scheduled' }));
      }
      db.scheduled = [];
      await user.click(screen.getByRole('button', { name: 'Save' }));

      expect(
        await screen.findByText('No longer scheduled. Your text is here.'),
      ).toBeInTheDocument();
      expect(field()).toHaveValue('good morning all');
      expect(field()).toBeEnabled();
      expect(sent).toEqual([]);
    },
  );

  it('knows its own text again after a lost answer', async () => {
    const { user, queryClient } = await startEdit();
    patch = (data) => {
      db.scheduled = [scheduled({ body: data.body })];
      return HttpResponse.error();
    };
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await settled(queryClient);
    expect(titles()).toEqual(['That did not work']);
    patch = () => undefined;
    await user.type(field()!, ' again');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(field()).toBeNull();
    });

    expect(titles()).toEqual(['That did not work']);
    expect(sent.map(({ body }) => body)).toEqual(['good morning all', 'good morning all again']);
  });

  it.each(['when the edit began', 'later'])(
    'keeps the place of the reason of a failed one that is gone (failed %s)',
    async (since) => {
      const failed = scheduled({ status: 'failed', failureCode: 'message.send_forbidden' });
      const { user, queryClient } = await startEdit([since === 'later' ? scheduled() : failed]);
      db.scheduled = [failed];
      await readList(queryClient);
      const reason = await screen.findByRole('alert');
      expect(reason).not.toHaveClass('invisible');
      const { textContent } = reason;
      db.scheduled = [];
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await screen.findByText('No longer scheduled. Your text is here.');
      await settled(queryClient);

      expect(reason).toBeInTheDocument();
      expect(reason).toHaveClass('invisible');
      expect(reason).toHaveTextContent(textContent);
    },
  );

  it.each(['fails', 'takes too long'])(
    'is saved all the same when the look at the list before it %s',
    async (outcome) => {
      const { user } = await startEdit();
      const read = held();
      server.use(
        http.get(
          '*/api/scheduled-messages',
          () => (outcome === 'fails' ? HttpResponse.error() : read.response),
          { once: true },
        ),
      );
      await user.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(
        () => {
          expect(field()).toBeNull();
        },
        { timeout: 4_000 },
      );

      expect(sent).toEqual([{ body: 'good morning all' }]);
      expect(toasts).not.toHaveBeenCalled();
      read.answer(HttpResponse.error());
    },
  );

  it('fails to save at once without a network, and is not sent later by itself', async () => {
    const { user } = await startEdit();
    goOffline();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(titles()).toEqual(['That did not work']);
    });

    expect(field()).toBeEnabled();
    expect(field()).toHaveValue('good morning all');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled();
    await sendsNothingOnReturn();
  });

  it('keeps the place of the warning about the length when its message is gone', async () => {
    const { queryClient } = await startEdit();
    fireEvent.change(field()!, { target: { value: 'x'.repeat(MESSAGE_BODY_MAX_LENGTH + 1) } });
    const warning = await screen.findByText(/^Shorten the message/);
    expect(warning).not.toHaveClass('invisible');
    db.scheduled = [];
    await readList(queryClient);
    await screen.findByText('No longer scheduled. Your text is here.');

    expect(warning).toBeInTheDocument();
    expect(warning).toHaveClass('invisible');
  });

  it('goes by the list that came to the screen during the look before a save', async () => {
    const { user, queryClient } = await startEdit();
    const read = held();
    server.use(http.get('*/api/scheduled-messages', () => read.response, { once: true }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    act(() => {
      queryClient.setQueryData(getScheduledMessagesListQueryKey({ channelId: A }), {
        scheduledMessages: [scheduled({ body: 'from the other tab' })],
      });
    });
    read.answer(HttpResponse.json({ scheduledMessages: [scheduled()] }));
    await waitFor(() => {
      expect(titles()).toEqual(['The scheduled message was changed elsewhere']);
    });

    expect(sent).toEqual([]);
  });

  it('goes by the list on screen when the look before a save fails', async () => {
    const { user, queryClient } = await startEdit();
    db.scheduled = [scheduled({ body: 'from the other tab' })];
    await readList(queryClient);
    db.down.add('scheduled');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(titles()).toEqual(['The scheduled message was changed elsewhere']);
    });

    expect(sent).toEqual([]);
  });

  it.each(['the look before the save', 'the refusal of the save'])(
    'remembers from %s that the message is gone, whatever the list does',
    async (from) => {
      const { user, goTo, queryClient } = await startEdit();
      let reads = 0;
      server.use(
        http.get('*/api/scheduled-messages', () => {
          reads += 1;
          return reads === 1 && from === 'the look before the save'
            ? HttpResponse.json({ scheduledMessages: [] })
            : HttpResponse.error();
        }),
      );
      patch = () => refusal(404, 'scheduled_message.not_found');
      await user.click(screen.getByRole('button', { name: 'Save' }));

      const note = 'No longer scheduled. Your text is here.';
      expect(await screen.findByText(note)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
      expect(titles()).toEqual(['Not saved: the message is no longer scheduled']);
      expect(sent).toHaveLength(from === 'the refusal of the save' ? 1 : 0);
      await settled(queryClient);
      goTo(B);
      goTo(A);
      await user.click(await screen.findByRole('button', { name: '1 scheduled' }));
      expect(screen.getByText(note)).toBeInTheDocument();
      expect(field()).toHaveValue('good morning all');
      // Also without any list.
      goTo(B);
      queryClient.removeQueries({ queryKey: getScheduledMessagesListQueryKey({ channelId: A }) });
      goTo(A);
      await user.click(await screen.findByRole('button', { name: 'Unsaved text' }));
      expect(screen.getByText(note)).toBeInTheDocument();
    },
  );

  it.each(['the save', 'the read before it'])(
    'hears nothing from the edit erased with the access (%s answers late)',
    async (late) => {
      const { user, goTo, queryClient } = await startEdit();
      const answer = held();
      if (late === 'the save') patch = () => answer.response;
      else {
        server.use(http.get('*/api/scheduled-messages', () => answer.response, { once: true }));
      }
      await user.click(screen.getByRole('button', { name: 'Save' }));
      if (late === 'the save') {
        await waitFor(() => {
          expect(sent).toHaveLength(1);
        });
      }
      act(() => {
        eraseKeptTexts(A);
      });
      const row = (await screen.findByText('good morning')).closest('li')!;
      goTo(B);
      goTo(A);
      expect(row).not.toBeInTheDocument();
      await user.click(await screen.findByRole('button', { name: '1 scheduled' }));
      await user.click(await screen.findByRole('button', { name: 'Edit' }));
      await user.type(field()!, ' new');
      answer.answer(
        late === 'the save' ? undefined : HttpResponse.json({ scheduledMessages: [scheduled()] }),
      );
      await settled(queryClient);

      expect(field()).toHaveValue('good morning new');
      expect(sent).toHaveLength(late === 'the save' ? 1 : 0);
      expect(toasts).not.toHaveBeenCalled();
    },
  );

  it('hears nothing of the failed save of an edit erased with the access', async () => {
    const { user, queryClient } = await startEdit();
    const save = held();
    patch = () => save.response;
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    act(() => {
      setScheduledEdit(A, SCHEDULED, {
        session: nextKeptId(),
        item: scheduled(),
        seen: ['good morning'],
        isGone: false,
        text: 'new',
        picks: [],
        saving: { stamp: getSessionStamp() },
      });
    });
    save.answer(refusal(404, 'scheduled_message.not_found'));
    await settled(queryClient);

    // The new edit still waits for its own save.
    expect(field()).toBeDisabled();
    expect(toasts).not.toHaveBeenCalled();
  });

  it('is there to copy while the list is not, and can be saved once it is', async () => {
    const { user, goTo, queryClient } = await startEdit();
    goTo(B);
    queryClient.removeQueries({ queryKey: getScheduledMessagesListQueryKey({ channelId: A }) });
    db.down.add('scheduled');
    goTo(A);
    // From the first render on, whatever becomes of the read.
    await user.click(screen.getByRole('button', { name: 'Unsaved text' }));
    const note = 'The list is not loaded. Your text is here.';
    expect(await screen.findByText(note)).toBeInTheDocument();
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(screen.getByText(note)).toBeInTheDocument();
    expect(field()).toHaveValue('good morning all');
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    const write = vi.spyOn(navigator.clipboard, 'writeText');
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(write).toHaveBeenCalledWith('good morning all');

    // Opening the list asks for it again.
    await user.keyboard('{Escape}');
    db.down.clear();
    await user.click(screen.getByRole('button', { name: 'Unsaved text' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    });
    expect(screen.queryByText(note)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
  });

  it('asks before it replaces a text written in another tab', async () => {
    const { user } = await startEdit();
    // This tab has not heard of it.
    db.scheduled = [scheduled({ body: 'from the other tab' })];
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(toasts).toHaveBeenCalled();
    });
    expect(sent).toEqual([]);
    expect(titles()).toEqual(['The scheduled message was changed elsewhere']);
    expect(toasts.mock.calls[0]![0].description).toContain('from the other tab');

    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(field()).toBeNull();
    });
    expect(sent).toEqual([{ body: 'good morning all' }]);
  });

  it('sends one save for two clicks in one frame', async () => {
    const { queryClient } = await startEdit();
    clickTwice(screen.getByRole('button', { name: 'Save' }));
    await settled(queryClient);

    expect(sent).toHaveLength(1);
    expect(field()).toBeNull();
  });

  it.each(['fails', 'succeeds'])('hears that its save %s after leaving', async (outcome) => {
    const { user, goTo, queryClient } = await startEdit();
    const save = held();
    patch = () => save.response;
    await user.click(screen.getByRole('button', { name: 'Save' }));
    goTo(B);
    save.answer(outcome === 'fails' ? refusal(404, 'scheduled_message.not_found') : undefined);
    await settled(queryClient);
    expect(titles()).toEqual(
      outcome === 'fails' ? ['Not saved: the message is no longer scheduled'] : [],
    );

    goTo(A);
    await user.click(await screen.findByRole('button', { name: '1 scheduled' }));
    if (outcome === 'fails') expect(field()).toHaveValue('good morning all');
    else expect(field()).toBeNull();
  });

  it('is erased with the access to the channel', async () => {
    db.scheduled = [scheduled()];
    const { user, goTo, queryClient } = openApp();
    await user.click(await screen.findByRole('button', { name: '1 scheduled' }));
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    await user.type(field()!, ' all');
    await user.keyboard('{Escape}');
    await enter(goTo, B);
    await act(() => applyChannelRemoved(queryClient, { channelIds: [A] }));
    await enter(goTo, A);
    await user.click(await screen.findByRole('button', { name: '1 scheduled' }));

    expect(await screen.findByText('good morning')).toBeInTheDocument();
    expect(field()).toBeNull();
  });

  it.each(['Cancel', 'a sign-out'])('is erased by %s', async (end) => {
    const { user, goTo, queryClient } = await startEdit();
    if (end === 'Cancel') await user.click(screen.getByRole('button', { name: 'Cancel' }));
    else await act(() => signOut());
    goTo(B);
    db.scheduled = [];
    act(() => {
      startTestSession();
    });
    await readList(queryClient);
    goTo(A);
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(screen.queryByRole('button', { name: 'Unsaved text' })).toBeNull();
  });
});
