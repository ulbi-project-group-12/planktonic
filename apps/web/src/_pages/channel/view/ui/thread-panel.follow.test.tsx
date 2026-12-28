import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type GetThreadResponse,
  THREAD_REPLY_NEW_EVENT,
  type ThreadReplyResponse,
} from '@app/contracts';
import { getSocket } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { resetComposerDrafts } from '../model/composer-drafts';
import {
  applyThreadReplyChangedEvent,
  applyThreadReplyNewEvent,
  subscribeToThreadEvents,
  threadQueryKey,
} from '../model/thread';
import { nextKeptId, setReplyEdit } from '../model/kept-texts';
import { ThreadPanel } from './thread-panel';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ROOT = '00000000-0000-7000-8000-000000000003';
const BORIS = '00000000-0000-7000-8000-000000000004';
const ME = '00000000-0000-7000-8000-000000000005';
const CREATED_AT = '2026-12-10T10:00:00.000Z';

const idOf = (group: number, n: number) =>
  `00000000-0000-7000-8${String(group).padStart(3, '0')}-${String(n).padStart(12, '0')}`;

function reply(threadSeq: number, authorId = BORIS): ThreadReplyResponse {
  return {
    id: idOf(1, threadSeq),
    clientMsgId: idOf(2, threadSeq),
    channelId: CHANNEL,
    parentId: ROOT,
    authorId,
    threadSeq,
    body: `reply ${String(threadSeq)}`,
    createdAt: CREATED_AT,
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
  };
}

const summary = (replyCount: number) => ({
  replyCount,
  lastReplyAt: CREATED_AT,
  recentReplierIds: [BORIS],
});

const root = (replyCount: number): GetThreadResponse['root'] => ({
  id: ROOT,
  seq: '1',
  channelId: CHANNEL,
  authorId: BORIS,
  clientMsgId: idOf(3, 1),
  body: 'root',
  createdAt: CREATED_AT,
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
  thread: summary(replyCount),
});

/**
 * The replies on the server, `pageSize` to a page; `asked` records each page's start. While `late`
 * is set, a page is read at once and its answer waits for it.
 */
function serveThread(total: number, pageSize = 50) {
  const thread = {
    replies: Array.from({ length: total }, (_, index) => reply(index + 1)),
    asked: [] as number[],
    failing: false,
    late: undefined as Promise<undefined> | undefined,
  };
  server.use(
    http.get('*/api/auth/me', () =>
      HttpResponse.json({ id: ME, name: 'Anna', email: 'a@example.com' }),
    ),
    http.get('*/api/channels/:channelId/messages/:rootId/replies', async ({ request }) => {
      const after = Number(new URL(request.url).searchParams.get('afterThreadSeq') ?? 0);
      thread.asked.push(after);
      if (thread.failing) return new HttpResponse(null, { status: 500 });
      const page = {
        root: root(thread.replies.length),
        replies: thread.replies.slice(after, after + pageSize),
        hasMore: after + pageSize < thread.replies.length,
      };
      await thread.late;
      return HttpResponse.json(page);
    }),
    http.post('*/api/channels/:channelId/messages/:rootId/replies', async ({ request }) => {
      const sent = (await request.json()) as { clientMsgId: string; body: string };
      const stored = { ...reply(thread.replies.length + 1, ME), ...sent };
      thread.replies.push(stored);
      return HttpResponse.json(stored, { status: 201 });
    }),
  );
  return thread;
}

/** Makes the next answers late; `asked` waits for a read to start, `answer` lets them through. */
function holdAnswers(thread: ReturnType<typeof serveThread>) {
  const before = thread.asked.length;
  const late = Promise.withResolvers<undefined>();
  thread.late = late.promise;
  const asked = () =>
    waitFor(() => {
      expect(thread.asked.length).toBeGreaterThan(before);
    });
  return {
    asked,
    answer: () => {
      thread.late = undefined;
      late.resolve(undefined);
    },
  };
}

/** jsdom has no layout: every message is 100 px tall, the viewport 300 (or what a test sets). */
const ROW = 100;
const layout = { viewport: 300, extra: 0 };
const resized = new Set<() => void>();
const LAYOUT_PROPERTIES = ['scrollHeight', 'clientHeight', 'scrollTop'] as const;

const isList = (element: Element) => element.getAttribute('role') === 'log';
const contentOf = (list: Element) =>
  isList(list) ? list.querySelectorAll('[data-message-id]').length * ROW + layout.extra : 0;

beforeEach(() => {
  layout.viewport = 300;
  layout.extra = 0;
  const tops = new WeakMap<Element, number>();
  const getters = {
    scrollHeight(this: HTMLElement) {
      return Math.max(contentOf(this), isList(this) ? layout.viewport : 0);
    },
    clientHeight(this: HTMLElement) {
      return isList(this) ? layout.viewport : 0;
    },
    scrollTop(this: HTMLElement) {
      const end = Math.max(0, contentOf(this) - layout.viewport);
      return Math.min(tops.get(this) ?? 0, end);
    },
  };
  for (const property of LAYOUT_PROPERTIES) {
    Object.defineProperty(HTMLElement.prototype, property, {
      configurable: true,
      get: getters[property],
      set(this: HTMLElement, value: number) {
        // No further than the end, as in a browser.
        tops.set(this, Math.min(value, Math.max(0, contentOf(this) - layout.viewport)));
      },
    });
  }
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private readonly callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
      }
      observe(element: Element) {
        if (isList(element)) resized.add(this.callback);
      }
      unobserve() {
        resized.delete(this.callback);
      }
      disconnect() {
        resized.delete(this.callback);
      }
    },
  );
});

afterEach(() => {
  for (const property of LAYOUT_PROPERTIES) Reflect.deleteProperty(HTMLElement.prototype, property);
  // An unsent reply outlives its panel.
  resetComposerDrafts();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const resize = (change: Partial<typeof layout>) => {
  Object.assign(layout, change);
  act(() => {
    for (const callback of resized) callback();
  });
};

const list = () => screen.getByRole('log');
const gap = () => list().scrollHeight - list().clientHeight - list().scrollTop;
const pill = () => screen.queryByRole('button', { name: /new repl/ });
const rowOf = (text: string) => screen.getByText(text).closest('article');

/** Where the messages stand in the window: the list starts at 0. */
function layOutRows() {
  return vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: Element,
  ) {
    if (isList(this)) return new DOMRect(0, 0, 100, layout.viewport);
    const rows = [...list().querySelectorAll('[data-message-id]')];
    const index = rows.findIndex((row) => row.contains(this));
    // Whatever is not in a message is below them all.
    return new DOMRect(0, (index < 0 ? rows.length : index) * ROW - list().scrollTop, 100, ROW);
  });
}

function scrollTo(top: number) {
  list().scrollTop = top;
  fireEvent.scroll(list());
}

const panel = (target: string | null) => (
  <ThreadPanel
    workspaceSlug="team"
    channelId={CHANNEL}
    rootId={ROOT}
    isArchived={false}
    canModerate={false}
    targetReplyId={target}
  />
);
const renderPanel = (targetReplyId: string | null = null) => renderWithApi(panel(targetReplyId));

async function openThread(lastLoaded: number, targetReplyId: string | null = null) {
  const { queryClient, unmount, rerender } = renderPanel(targetReplyId);
  await screen.findByText(`reply ${String(lastLoaded)}`);
  await waitFor(() => {
    expect(queryClient.isFetching()).toBe(0);
  });
  /** A `thread:reply:new` event, once the panel has rendered it. */
  const arrive = async (thread: ReturnType<typeof serveThread>, authorId = BORIS) => {
    const added = reply(thread.replies.length + 1, authorId);
    thread.replies.push(added);
    const payload = { reply: added, thread: summary(added.threadSeq) };
    act(() => {
      // The panel listens too, besides the channel page that owns the cache.
      for (const listener of getSocket().listeners(THREAD_REPLY_NEW_EVENT)) listener(payload);
      applyThreadReplyNewEvent(queryClient, CHANNEL, payload);
    });
    await screen.findByText(`${String(added.threadSeq)} replies`);
  };
  /** Another link to this thread, while it is open. */
  const link = (target: string) => {
    rerender(panel(target));
  };
  /** Opens the editor of a reply. */
  const openEditor = (edited: ThreadReplyResponse) => {
    act(() => {
      setReplyEdit(ROOT, {
        session: nextKeptId(),
        channelId: CHANNEL,
        reply: edited,
        text: edited.body,
        picks: [],
        initialText: edited.body,
        saving: null,
        error: null,
      });
    });
  };
  const closeEditor = () => {
    act(() => {
      setReplyEdit(ROOT, null);
    });
  };
  /** The same, and the reader stands in the field. */
  const edit = (edited: ThreadReplyResponse) => {
    openEditor(edited);
    act(() => {
      screen.getByRole('textbox', { name: 'Edit message' }).focus();
    });
  };
  return { queryClient, unmount, arrive, link, edit, openEditor, closeEditor };
}

const sendReply = async (user: ReturnType<typeof userEvent.setup>, body: string) => {
  await user.type(screen.getByPlaceholderText('Reply…'), body);
  await user.click(screen.getByRole('button', { name: 'Send' }));
};

describe('ThreadPanel: following new replies (UL-851)', () => {
  it('opens at its top', async () => {
    serveThread(6);
    await openThread(6);

    expect(list().scrollTop).toBe(0);
    expect(pill()).not.toBeInTheDocument();
  });

  it('shows a reader at the end every new reply', async () => {
    const thread = serveThread(6);
    const { arrive } = await openThread(6);
    scrollTo(400);

    await arrive(thread);
    expect(list().scrollTop).toBe(500);
    await arrive(thread);
    expect(list().scrollTop).toBe(600);
    expect(pill()).not.toBeInTheDocument();
  });

  it('follows from the start in a thread that fits, once it no longer does', async () => {
    const thread = serveThread(2);
    const { arrive } = await openThread(2);

    await arrive(thread);

    expect(list().scrollTop).toBe(100);
    expect(pill()).not.toBeInTheDocument();
  });

  it('leaves a reader who scrolled up where they are, counts, and goes to the end on a click', async () => {
    const thread = serveThread(6);
    const { arrive } = await openThread(6);
    const user = userEvent.setup();
    scrollTo(400);
    scrollTo(150);

    await arrive(thread);
    expect(pill()).toHaveTextContent('1 new reply');
    await arrive(thread);
    expect(pill()).toHaveTextContent('2 new replies');
    expect(list().scrollTop).toBe(150);
    expect(list()).not.toContainElement(pill());

    await user.click(pill()!);

    expect(gap()).toBe(0);
    expect(pill()).not.toBeInTheDocument();
    expect(rowOf('reply 8')).toHaveFocus();
    await arrive(thread);
    expect(gap()).toBe(0);
  });

  it('does not pull back a reader who has only begun to scroll up', async () => {
    const thread = serveThread(6);
    const { arrive } = await openThread(6);
    scrollTo(400);
    scrollTo(380);

    await arrive(thread);

    expect(list().scrollTop).toBe(380);
    expect(pill()).toHaveTextContent('1 new reply');
  });

  it('forgets the count once the reader scrolls to the end', async () => {
    const thread = serveThread(6);
    const { arrive } = await openThread(6);
    await arrive(thread);
    expect(pill()).toHaveTextContent('1 new reply');

    scrollTo(500);
    expect(pill()).not.toBeInTheDocument();
    scrollTo(100);
    expect(pill()).not.toBeInTheDocument();
  });

  it('shows an own reply to a reader who had scrolled up', async () => {
    serveThread(6);
    await openThread(6);
    const user = userEvent.setup();

    await sendReply(user, 'mine');

    expect(rowOf('mine')).toBeInTheDocument();
    expect(gap()).toBe(0);
    await screen.findByText('7 replies');
    expect(gap()).toBe(0);
    expect(pill()).not.toBeInTheDocument();
  });

  it('shows an own reply sent into a thread that is not loaded to its end', async () => {
    const thread = serveThread(9, 4);
    await openThread(4);
    const user = userEvent.setup();

    await sendReply(user, 'mine');

    await screen.findByText('reply 9');
    await waitFor(() => {
      expect(screen.queryByText('Sending…')).not.toBeInTheDocument();
    });
    expect(gap()).toBe(0);
    expect(thread.asked).toEqual([0, 4, 8]);
  });

  it('neither moves for nor counts an own reply sent from another device', async () => {
    const thread = serveThread(6);
    const { arrive } = await openThread(6);

    await arrive(thread, ME);

    expect(list().scrollTop).toBe(0);
    expect(pill()).not.toBeInTheDocument();
  });

  it('does not count an own reply from another device past the loaded pages', async () => {
    const thread = serveThread(9, 4);
    const { arrive } = await openThread(4);

    await arrive(thread, ME);
    expect(pill()).not.toBeInTheDocument();
    await arrive(thread);

    expect(pill()).toHaveTextContent('1 new reply');
    expect(thread.asked).toEqual([0]);
  });

  it('counts by the replies of its own thread only', async () => {
    const thread = serveThread(9, 4);
    const { arrive } = await openThread(4);
    // An own reply with the same number, in another thread of the channel: no reply to skip here.
    const other = { ...reply(10, ME), id: idOf(1, 99), parentId: idOf(4, 1) };
    act(() => {
      const payload = { reply: other, thread: summary(10) };
      for (const listener of getSocket().listeners(THREAD_REPLY_NEW_EVENT)) listener(payload);
    });

    await arrive(thread);

    expect(pill()).toHaveTextContent('1 new reply');
  });

  it('counts replies past the loaded pages, and reads on to the end on a click', async () => {
    const thread = serveThread(9, 4);
    const { arrive } = await openThread(4);
    const user = userEvent.setup();
    scrollTo(200);

    await arrive(thread);
    expect(list().scrollTop).toBe(200);
    expect(pill()).toHaveTextContent('1 new reply');
    expect(thread.asked).toEqual([0]);

    await user.click(pill()!);

    await screen.findByText('reply 10');
    expect(thread.asked).toEqual([0, 4, 8]);
    expect(gap()).toBe(0);
    await waitFor(() => {
      expect(rowOf('reply 10')).toHaveFocus();
    });
    expect(pill()).not.toBeInTheDocument();
  });

  it('says that the rest did not load, and tries again', async () => {
    const thread = serveThread(9, 4);
    const { arrive } = await openThread(4);
    const user = userEvent.setup();
    await arrive(thread);
    thread.failing = true;

    act(() => {
      pill()!.focus();
    });
    fireEvent.click(pill()!);
    expect(pill()).toBeDisabled();
    // A browser takes the focus from a disabled button, jsdom does not.
    act(() => {
      list().tabIndex = 0;
      list().focus();
      list().blur();
    });
    expect(document.body).toHaveFocus();

    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the thread.");
    expect(pill()).toBeEnabled();
    expect(pill()).toHaveFocus();
    // Enter still held from the press does not read again; a new press does.
    expect(fireEvent.keyDown(pill()!, { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(pill()!, { key: 'Enter' })).toBe(true);
    thread.failing = false;
    await user.click(pill()!);
    expect(await screen.findByText('reply 10')).toBeInTheDocument();
    expect(gap()).toBe(0);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the place of a reader who loads more, even right after an own reply', async () => {
    const thread = serveThread(9, 4);
    await openThread(4);
    const user = userEvent.setup();
    server.use(
      http.post('*/api/channels/:channelId/messages/:rootId/replies', () =>
        HttpResponse.json({ code: 'message.not_found', message: 'gone' }, { status: 404 }),
      ),
    );
    await sendReply(user, 'mine');
    await screen.findByRole('button', { name: 'Delete' });
    const place = list().scrollTop;
    expect(gap()).toBe(0);

    // No pointer events: a press alone would hold the panel for a moment.
    fireEvent.click(screen.getByRole('button', { name: 'Load more replies' }));

    await screen.findByText('reply 8');
    expect(list().scrollTop).toBe(place);
    expect(thread.asked).toEqual([0, 4]);
  });

  it('stays at the end when sizes change, and only there', async () => {
    serveThread(6);
    await openThread(6);
    scrollTo(400);

    // The composer grows, then a picture in the last reply loads.
    resize({ viewport: 180 });
    expect(gap()).toBe(0);
    resize({ extra: 250 });
    expect(gap()).toBe(0);

    scrollTo(200);
    resize({ viewport: 100 });
    expect(list().scrollTop).toBe(200);
  });

  it('stays at the end when a scroll event comes after the composer has grown', async () => {
    serveThread(6);
    await openThread(6);
    scrollTo(400);

    layout.viewport = 180;
    fireEvent.scroll(list());
    resize({});

    expect(gap()).toBe(0);
  });

  it('does not move for an edit', async () => {
    serveThread(6);
    const { queryClient } = await openThread(6);
    scrollTo(370);

    act(() => {
      applyThreadReplyChangedEvent(queryClient, CHANNEL, {
        reply: { ...reply(6), body: 'changed', version: 2, editedAt: CREATED_AT },
      });
    });

    await screen.findByText('changed');
    expect(list().scrollTop).toBe(370);
  });

  it('moves nothing under a press, and follows once its click is through', async () => {
    const thread = serveThread(6);
    const { arrive } = await openThread(6);
    scrollTo(400);

    fireEvent.pointerDown(rowOf('reply 6')!, { button: 0 });
    await arrive(thread);
    expect(list().scrollTop).toBe(400);
    expect(pill()).not.toBeInTheDocument();

    fireEvent.pointerUp(window);
    expect(list().scrollTop).toBe(400);
    await waitFor(() => {
      expect(gap()).toBe(0);
    });
  });

  it.each([
    { of: 'an element', from: () => rowOf('reply 6')!, held: true },
    { of: 'the window', from: () => window, held: false },
  ])('after a blur of $of the press goes on: $held', async ({ from, held }) => {
    const thread = serveThread(6);
    const { arrive } = await openThread(6);
    scrollTo(400);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });

    fireEvent.pointerDown(rowOf('reply 6')!, { button: 0 });
    // A mouse press takes the focus from where it was.
    fireEvent.blur(from());
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    await arrive(thread);

    expect(list().scrollTop).toBe(held ? 400 : 500);
  });

  it('shows no button over what is being pressed until the click is through', async () => {
    const thread = serveThread(9, 4);
    const { arrive } = await openThread(4);

    fireEvent.pointerDown(screen.getByRole('button', { name: 'Load more replies' }), { button: 0 });
    await arrive(thread);
    expect(pill()).not.toBeInTheDocument();

    fireEvent.pointerUp(window);
    expect(pill()).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '1 new reply' })).toBeInTheDocument();
  });

  it('keeps a pressed button in place when a reply lands above it', async () => {
    const thread = serveThread(6);
    const { arrive } = await openThread(6);
    const user = userEvent.setup();
    server.use(
      http.post('*/api/channels/:channelId/messages/:rootId/replies', () => HttpResponse.error()),
    );
    await sendReply(user, 'mine');
    const retry = await screen.findByRole('button', { name: 'Retry' });
    const rect = layOutRows();
    try {
      const { top } = retry.getBoundingClientRect();
      fireEvent.pointerDown(retry, { button: 0 });
      await arrive(thread);

      expect(retry).toBeInTheDocument();
      expect(retry.getBoundingClientRect().top).toBe(top);
    } finally {
      rect.mockRestore();
    }
  });

  it('keeps the place of a reader whose press on "Load more" is just through', async () => {
    serveThread(9, 4);
    await openThread(4);
    scrollTo(200);
    const rect = layOutRows();
    try {
      const more = screen.getByRole('button', { name: 'Load more replies' });
      fireEvent.pointerDown(more, { button: 0 });
      fireEvent.pointerUp(more);
      fireEvent.click(more);
      await screen.findByText('reply 8');

      expect(list().scrollTop).toBe(200);
    } finally {
      rect.mockRestore();
    }
  });

  it('brings an editor that opens partly above the list into view', async () => {
    serveThread(6);
    const { openEditor } = await openThread(6);
    scrollTo(350);
    const rect = layOutRows();
    try {
      openEditor(reply(3));
      expect(list().scrollTop).toBe(300);
    } finally {
      rect.mockRestore();
    }
  });

  it('does not move for an editor that opens', async () => {
    serveThread(6);
    const { openEditor } = await openThread(6);
    scrollTo(400);

    layout.extra = 80;
    openEditor(reply(5));
    resize({});

    expect(list().scrollTop).toBe(400);
  });

  it('follows again once a reader at the end has saved an edit', async () => {
    const thread = serveThread(6);
    const { arrive, openEditor, closeEditor } = await openThread(6);
    scrollTo(400);
    layout.extra = 80;
    openEditor(reply(6));
    resize({});

    // The saved reply is a line taller than it was.
    layout.extra = 12;
    closeEditor();
    await arrive(thread);

    expect(gap()).toBe(0);
    expect(pill()).not.toBeInTheDocument();
  });

  it('leaves the field of a reader who edits a reply where it is, and counts', async () => {
    const thread = serveThread(6);
    const { arrive, edit } = await openThread(6);
    scrollTo(400);
    edit(reply(5));

    await arrive(thread);
    resize({ extra: 60 });

    expect(list().scrollTop).toBe(400);
    expect(pill()).toHaveTextContent('1 new reply');
  });

  it.each([
    {
      how: 'opens at the end',
      act: () => {
        resize({});
      },
    },
    {
      how: 'is scrolled to the end',
      act: () => {
        scrollTo(300);
        scrollTo(400);
      },
    },
  ])('does not move an editor without the focus that $how', async ({ act: settle }) => {
    const thread = serveThread(6);
    const { arrive, openEditor } = await openThread(6);
    scrollTo(400);
    openEditor(reply(6));
    settle();

    await arrive(thread);

    expect(list().scrollTop).toBe(400);
    expect(pill()).toHaveTextContent('1 new reply');
  });

  it('shows an own reply sent while another one is being edited', async () => {
    serveThread(6);
    const { openEditor } = await openThread(6);
    const user = userEvent.setup();
    openEditor(reply(2));

    await sendReply(user, 'mine');

    await screen.findByText('7 replies');
    expect(gap()).toBe(0);
  });

  it('counts what came during a press that became a scroll up', async () => {
    const thread = serveThread(6);
    const { arrive } = await openThread(6);
    scrollTo(400);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });

    fireEvent.pointerDown(rowOf('reply 6')!, { button: 0 });
    await arrive(thread);
    scrollTo(300);
    fireEvent.pointerCancel(window);
    act(() => {
      vi.advanceTimersByTime(1_000);
    });

    expect(list().scrollTop).toBe(300);
    expect(pill()).toHaveTextContent('1 new reply');
  });

  it('reads on when a new read of the thread leaves out its newest replies', async () => {
    const thread = serveThread(4, 4);
    const { queryClient, arrive } = await openThread(4);
    scrollTo(200);
    await arrive(thread);
    expect(gap()).toBe(0);

    // One page is read again, and it ends before the live reply.
    await act(() => queryClient.refetchQueries({ queryKey: threadQueryKey(CHANNEL, ROOT) }));

    await waitFor(() => {
      expect(thread.asked).toEqual([0, 0, 4]);
    });
    expect(await screen.findByText('reply 5')).toBeInTheDocument();
    expect(gap()).toBe(0);
    expect(pill()).not.toBeInTheDocument();
  });

  describe('when a reply arrives while an older page is on its way', () => {
    it('goes on to it after a click on the button', async () => {
      const thread = serveThread(5, 4);
      const { arrive } = await openThread(4);
      await arrive(thread);
      const late = holdAnswers(thread);

      fireEvent.click(pill()!);
      await late.asked();
      await arrive(thread);
      late.answer();

      expect(await screen.findByText('reply 7')).toBeInTheDocument();
      expect(screen.getByText('7 replies')).toBeInTheDocument();
      expect(thread.asked).toEqual([0, 4, 6]);
      expect(gap()).toBe(0);
      expect(pill()).not.toBeInTheDocument();
    });

    it('still offers it to a reader who loads more', async () => {
      const thread = serveThread(5, 4);
      const { arrive } = await openThread(4);
      const late = holdAnswers(thread);

      fireEvent.click(screen.getByRole('button', { name: 'Load more replies' }));
      await late.asked();
      await arrive(thread);
      late.answer();

      await screen.findByText('reply 5');
      expect(screen.getByText('6 replies')).toBeInTheDocument();
      expect(pill()).toHaveTextContent('1 new reply');
      // The end of what is loaded is not the end of the thread: nothing counts as read there.
      scrollTo(10_000);
      expect(pill()).toHaveTextContent('1 new reply');

      fireEvent.click(screen.getByRole('button', { name: 'Load more replies' }));
      expect(await screen.findByText('reply 6')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Load more replies' })).not.toBeInTheDocument();
    });

    it('shows it after the first read of the thread', async () => {
      const thread = serveThread(2);
      const late = holdAnswers(thread);
      const socket = new Map<string, (payload: unknown) => void>();
      const { queryClient } = renderPanel();
      const unsubscribe = subscribeToThreadEvents(CHANNEL, queryClient, {
        on: (event: string, handler: (payload: unknown) => void) => socket.set(event, handler),
        off: vi.fn(),
      } as unknown as Parameters<typeof subscribeToThreadEvents>[2]);
      await late.asked();

      thread.replies.push(reply(3));
      socket.get(THREAD_REPLY_NEW_EVENT)!({ reply: reply(3), thread: summary(3) });
      late.answer();

      expect(await screen.findByText('reply 3')).toBeInTheDocument();
      expect(screen.getByText('3 replies')).toBeInTheDocument();
      unsubscribe();
    });

    it('keeps it when the thread is read again', async () => {
      const thread = serveThread(3);
      const { queryClient, arrive } = await openThread(3);
      scrollTo(100);
      const late = holdAnswers(thread);
      const read = queryClient.refetchQueries({ queryKey: threadQueryKey(CHANNEL, ROOT) });
      await late.asked();
      await arrive(thread);
      late.answer();
      await act(() => read);

      expect(await screen.findByText('reply 4')).toBeInTheDocument();
      expect(screen.getByText('4 replies')).toBeInTheDocument();
      expect(thread.asked).toEqual([0, 0]);
      expect(gap()).toBe(0);
    });
  });

  it('does not count a reply as seen that is not in the list', async () => {
    const thread = serveThread(6);
    const { queryClient } = await openThread(6);
    scrollTo(400);

    // The server does not give reply 7, so the thread ends without it.
    thread.replies.push(reply(8));
    act(() => {
      applyThreadReplyNewEvent(queryClient, CHANNEL, { reply: reply(8), thread: summary(8) });
    });
    await waitFor(() => {
      expect(thread.asked).toEqual([0, 6]);
    });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Load more replies' })).not.toBeInTheDocument();
    });
    expect(gap()).toBe(0);
    expect(pill()).not.toBeInTheDocument();

    scrollTo(100);

    expect(pill()).toHaveTextContent('2 new replies');
  });

  it('forgets a failed read once the reader has loaded the rest', async () => {
    const thread = serveThread(7, 4);
    const { arrive } = await openThread(4);
    await arrive(thread);
    thread.failing = true;
    fireEvent.click(pill()!);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    thread.failing = false;
    scrollTo(0);
    fireEvent.click(screen.getByRole('button', { name: 'Load more replies' }));
    await screen.findByText('reply 8');
    scrollTo(600);
    scrollTo(0);

    await arrive(thread);

    expect(pill()).toHaveTextContent('1 new reply');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('leaves the scroll to a linked reply alone, also for a reader who was at the end', async () => {
    const thread = serveThread(9);
    const scrollIntoView = vi.fn(function (this: Element) {
      this.closest<HTMLElement>('[role="log"]')!.scrollTop = 250;
    });
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value: scrollIntoView,
    });
    try {
      const { arrive, link } = await openThread(9);
      scrollTo(700);

      link(reply(4).id);
      await waitFor(() => {
        expect(rowOf('reply 4')).toHaveClass('bg-brand-subtle');
      });
      // The event of that scroll has not come yet.
      await arrive(thread);

      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(list().scrollTop).toBe(250);
      expect(pill()).toHaveTextContent('1 new reply');
    } finally {
      if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original);
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    }
  });

  it('follows in a thread that does not have the linked reply', async () => {
    const thread = serveThread(6);
    const { arrive } = await openThread(6, idOf(9, 9));
    scrollTo(400);

    await arrive(thread);

    expect(gap()).toBe(0);
  });

  it('leaves no observer behind', async () => {
    serveThread(2);
    const { unmount } = await openThread(2);
    expect(resized.size).toBe(1);

    unmount();

    expect(resized.size).toBe(0);
    expect(within(document.body).queryByRole('log')).not.toBeInTheDocument();
  });
});
