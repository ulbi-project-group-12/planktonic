import type { ReactNode } from 'react';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { VirtuosoMockContext } from 'react-virtuoso';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { createStore } from 'zustand';
import type {
  MessageResponse,
  ScheduledMessageResponse,
  ThreadReplyResponse,
} from '@app/contracts';
import { applyChannelRemoved } from '@/entities/channel';
import type { VoiceRoomStore } from '@/features/voice-room';
import {
  createQueryClient,
  getScheduledMessagesListQueryKey,
  sessionStore,
  signOut,
} from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi, startTestSession } from '@/shared/lib/testing';
import * as toastModule from '@/shared/ui/toast';
import { resetComposerDrafts } from '../model/composer-drafts';
import { messagesQueryKey } from '../model/messages';
import { closeThread, openThread, threadQueryKey } from '../model/thread';
import { CallSummary } from './call-summary';
import { ChannelView } from './channel-view';
import { ScheduledMessagesPanel } from './scheduled-messages-panel';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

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
  };
  server.use(
    http.get('*/api/auth/me', () => HttpResponse.json({ id: ME, name: 'Me', email: 'm@e.com' })),
    http.get('*/api/workspaces/:slug/members', () =>
      HttpResponse.json([
        { userId: ME, name: 'Me', role: 'MEMBER' },
        { userId: ANN, name: 'Ann', role: 'MEMBER' },
      ]),
    ),
    http.get<{ id: string }>('*/api/workspaces/:slug/channels/:id', ({ params }) =>
      db.lost.has(params.id)
        ? refusal(404, 'channel.not_found')
        : HttpResponse.json({
            id: params.id,
            name: params.id === A ? 'alpha' : 'beta',
            description: '',
            type: 'PUBLIC',
            projectKey: 'WEB',
            archivedAt: db.archived.has(params.id) ? '2026-12-10T10:00:00.000Z' : null,
            canManageChannel: false,
          }),
    ),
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
      HttpResponse.json({
        root: { ...message(A, 8, 'root'), id: ROOT },
        replies: [reply],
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

/** Opens the editor of the first message of A and types into it. */
async function editFirst(user: ReturnType<typeof userEvent.setup>, typed = ' typed') {
  await screen.findByText('later in A');
  const row = document.querySelector<HTMLElement>(`[data-message-id="${own().id}"]`)!;
  await waitFor(() => {
    expect(row).toHaveTextContent('@Ann');
  });
  await user.click(feedButton('Message actions', row));
  await user.click(screen.getByRole('menuitem', { name: 'Edit' }));
  await user.type(editor()!, typed);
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
    await screen.findByText('later in A');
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

  it('asks before it replaces a text written in another tab', async () => {
    const { user, queryClient } = await startEdit();
    db.scheduled = [scheduled({ body: 'from the other tab' })];
    await readList(queryClient);
    await user.click(screen.getByRole('button', { name: 'Save' }));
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
    expect(titles()).toEqual(outcome === 'fails' ? ['That did not work'] : []);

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
