import { useState } from 'react';
import { onlineManager } from '@tanstack/react-query';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import {
  type GetThreadResponse,
  MESSAGE_BODY_MAX_LENGTH,
  type ThreadReplyResponse,
} from '@app/contracts';
import { createQueryClient, getSocket } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { noteNavigation } from '@/shared/config';
import { goOffline, renderWithApi } from '@/shared/lib/testing';
import { applyReply, applyThreadRoot, catchUpThread, threadQueryKey } from '../model/thread';
import { resetComposerDrafts } from '../model/composer-drafts';
import { ThreadPanel } from './thread-panel';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ROOT = '00000000-0000-7000-8000-000000000003';
const AUTHOR = '00000000-0000-7000-8000-000000000004';

const root: GetThreadResponse['root'] = {
  id: ROOT,
  seq: '1',
  channelId: CHANNEL,
  authorId: AUTHOR,
  clientMsgId: '019a8f00-0000-7000-8000-000000000005',
  body: 'root',
  createdAt: '2026-12-10T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

const replyId = (threadSeq: number) =>
  `00000000-0000-7000-8000-0000000001${String(threadSeq).padStart(2, '0')}`;

function reply(threadSeq: number, body = `reply ${String(threadSeq)}`): ThreadReplyResponse {
  return {
    channelId: CHANNEL,
    authorId: AUTHOR,
    createdAt: root.createdAt,
    version: 1,
    editedAt: null,
    deletedAt: null,
    deletedByModerator: false,
    id: replyId(threadSeq),
    clientMsgId: replyId(threadSeq + 50),
    body,
    parentId: ROOT,
    threadSeq,
  };
}

/** A thread of `total` replies served two to a page; `asked` records each page's start. */
function serveThread(total: number, failFrom = Infinity) {
  const asked: number[] = [];
  server.use(
    http.get('*/api/channels/:channelId/messages/:rootId/replies', ({ request }) => {
      const after = Number(new URL(request.url).searchParams.get('afterThreadSeq') ?? 0);
      asked.push(after);
      if (after >= failFrom) return new HttpResponse(null, { status: 500 });
      const replies = [after + 1, after + 2].filter((seq) => seq <= total).map((seq) => reply(seq));
      return HttpResponse.json({ root, replies, hasMore: after + 2 < total });
    }),
  );
  return asked;
}

/** The panel, which "Toggle panel" closes and opens anew. */
function Host({ targetReplyId }: { targetReplyId: string | null }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(!open);
        }}
      >
        Toggle panel
      </button>
      {open ? (
        <ThreadPanel
          workspaceSlug="team"
          channelId={CHANNEL}
          rootId={ROOT}
          isArchived={false}
          canModerate={false}
          targetReplyId={targetReplyId}
          mentionSource={{
            kind: 'people',
            people: [{ userId: AUTHOR, name: 'Boris' }],
            offerHere: false,
          }}
        />
      ) : null}
    </>
  );
}

const panel = (targetReplyId: string | null) => <Host targetReplyId={targetReplyId} />;

const rowOf = (text: string) => screen.getByText(text).closest('article');
const LINK_NOT_FOUND =
  'This message was not found. It may have been deleted, or you have no access to it.';

let scrollIntoView: MockInstance;

beforeEach(() => {
  resetComposerDrafts();
  (Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
  scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
});

afterEach(() => {
  scrollIntoView.mockRestore();
  onlineManager.setOnline(true);
});

describe('ThreadPanel: a linked reply (UL-841)', () => {
  it('reads on to the reply, then scrolls to it, focuses and highlights it', async () => {
    const asked = serveThread(9);
    renderWithApi(panel(replyId(5)));

    // The focus moves in an animation frame, the highlight renders after it: both are waited for.
    await waitFor(
      () => {
        expect(rowOf('reply 5')).toHaveFocus();
        expect(rowOf('reply 5')).toHaveClass('bg-brand-subtle');
      },
      // The focus moves in a real animation frame; a loaded parallel test run may need more than
      // the one-second default before that frame and the React render have both happened.
      { timeout: 3000 },
    );
    expect(rowOf('reply 4')).not.toHaveClass('bg-brand-subtle');
    expect(scrollIntoView.mock.instances).toEqual([rowOf('reply 5')]);
    // No page past the one that holds the reply.
    expect(asked).toEqual([0, 2, 4]);
  }, 10_000);

  it('opens the thread of a deleted root on the linked reply (UL-916)', async () => {
    server.use(
      http.get('*/api/channels/:channelId/messages/:rootId/replies', () =>
        HttpResponse.json({
          root: { ...root, body: '', deletedAt: root.createdAt },
          replies: [reply(1), reply(2)],
          hasMore: false,
        }),
      ),
    );
    renderWithApi(panel(replyId(2)));

    await waitFor(
      () => {
        expect(rowOf('reply 2')).toHaveClass('bg-brand-subtle');
      },
      { timeout: 3000 },
    );
    expect(screen.getByText('Message deleted')).toBeInTheDocument();
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();
  });

  it('stops at a page that fails and keeps what is loaded', async () => {
    const asked = serveThread(9, 2);
    renderWithApi(panel(replyId(5)));

    expect(await screen.findByText('reply 2')).toBeInTheDocument();
    await waitFor(() => {
      expect(asked).toEqual([0, 2]);
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Load more replies' })).toBeEnabled();
    });
    expect(asked).toEqual([0, 2]);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('reads one page and moves nothing without a linked reply', async () => {
    const asked = serveThread(9);
    renderWithApi(panel(null));

    expect(await screen.findByText('reply 2')).toBeInTheDocument();
    expect(asked).toEqual([0]);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('says when the linked reply is absent from a short thread, outside the moving rows', async () => {
    const asked = serveThread(2);
    const user = userEvent.setup();
    renderWithApi(panel(replyId(5)));

    const text = await screen.findByText(LINK_NOT_FOUND);
    expect(text.closest('[role="log"]')).toBeNull();
    expect(screen.getByText('reply 2')).toBeInTheDocument();
    expect(asked).toEqual([0]);
    expect(scrollIntoView).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();
  });

  it('reads every page before saying that the linked reply is absent', async () => {
    const asked = serveThread(9);
    renderWithApi(panel(replyId(20)));

    expect(await screen.findByText(LINK_NOT_FOUND)).toBeInTheDocument();
    expect(screen.getByText('reply 9')).toBeInTheDocument();
    expect(asked).toEqual([0, 2, 4, 6, 8]);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it('does not say that the reply is absent when a page fails', async () => {
    const asked = serveThread(9, 2);
    renderWithApi(panel(replyId(5)));

    await waitFor(() => {
      expect(asked).toEqual([0, 2]);
    });
    expect(await screen.findByRole('button', { name: 'Load more replies' })).toBeEnabled();
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();
  });

  const TOKEN = `<@${AUTHOR}>`;

  /** One own reply with `body`; `save` answers its PATCH. Opens its editor. */
  async function editReply(
    body: string,
    save: (sent: { body: string; version: number }) => Response | Promise<Response>,
  ) {
    server.use(
      http.get('*/api/auth/me', () =>
        HttpResponse.json({ id: AUTHOR, name: 'Boris', email: 'b@example.com' }),
      ),
      http.get('*/api/workspaces/:slug/members', () =>
        HttpResponse.json([{ userId: AUTHOR, name: 'Boris', role: 'MEMBER' }]),
      ),
      http.get('*/api/channels/:channelId/messages/:rootId/replies', () =>
        HttpResponse.json({ root, replies: [reply(1, body), reply(2)], hasMore: false }),
      ),
      http.patch('*/api/channels/:channelId/messages/:rootId/replies/:id', async ({ request }) =>
        save((await request.json()) as { body: string; version: number }),
      ),
    );
    const user = userEvent.setup();
    renderWithApi(panel(null));
    await openMenu(user, (await screen.findByText('@Boris')).closest('article'));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    return { user, editor: screen.getByRole('textbox', { name: 'Edit message' }) };
  }

  async function openMenu(user: ReturnType<typeof userEvent.setup>, row: HTMLElement | null) {
    if (!row) throw new Error('no reply row');
    await user.hover(row);
    await user.click(within(row).getByRole('button', { name: 'Message actions' }));
  }

  const toggle = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(screen.getByRole('button', { name: 'Toggle panel' }));

  it('shows a mention by name, in the reply and in its editor, and saves it as a mention', async () => {
    const bodies: unknown[] = [];
    const { user, editor } = await editReply(`hi ${TOKEN}`, (sent) => {
      bodies.push(sent);
      return HttpResponse.json({ ...reply(1, sent.body), version: 2 });
    });
    expect(editor).toHaveValue('hi @Boris');

    await user.type(editor, 'hello', { initialSelectionStart: 0, initialSelectionEnd: 2 });
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(editor).not.toBeInTheDocument();
    });
    expect(bodies).toEqual([{ body: `hello ${TOKEN}`, version: 1 }]);
  });

  it('saves a name typed by hand as text once its mention was deleted', async () => {
    const bodies: string[] = [];
    const { user, editor } = await editReply(`hi ${TOKEN}`, (sent) => {
      bodies.push(sent.body);
      return HttpResponse.json({ ...reply(1, sent.body), version: 2 });
    });
    await user.clear(editor);
    await user.type(editor, 'ask @Boris');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(bodies).toEqual(['ask @Boris']);
    });
  });

  it('checks the length a reply is stored with, not the shorter one shown', async () => {
    const { user, editor } = await editReply(
      `${TOKEN} ${'x'.repeat(MESSAGE_BODY_MAX_LENGTH - TOKEN.length - 1)}`,
      () => HttpResponse.error(),
    );
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();

    await user.type(editor, 'y');

    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('keeps an unfinished edit while the panel is closed, and never replaces it', async () => {
    const { user, editor } = await editReply(`hi ${TOKEN}`, () => HttpResponse.error());
    await user.type(editor, ' unsaved');

    await toggle(user);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    await toggle(user);

    expect(await screen.findByDisplayValue('hi @Boris unsaved')).toBeInTheDocument();
    await openMenu(user, rowOf('reply 2'));
    expect(await screen.findByRole('menuitem', { name: 'Edit' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('ends the edit when its save succeeds after the panel has closed', async () => {
    let answer: () => void = () => undefined;
    const { user, editor } = await editReply(`hi ${TOKEN}`, async (sent) => {
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return HttpResponse.json({ ...reply(1, sent.body), version: 2 });
    });
    await user.type(editor, ' saved');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await toggle(user);
    await toggle(user);
    expect(await screen.findByDisplayValue('hi @Boris saved')).toBeInTheDocument();

    answer();

    await waitFor(() => {
      expect(screen.queryByDisplayValue('hi @Boris saved')).not.toBeInTheDocument();
    });
  });

  it('keeps what was typed while the edit was being saved, on the saved version', async () => {
    const versions: number[] = [];
    let answer: () => void = () => undefined;
    const { user, editor } = await editReply(`hi ${TOKEN}`, async (sent) => {
      versions.push(sent.version);
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return HttpResponse.json({ ...reply(1, sent.body), version: sent.version + 1 });
    });
    const save = () => screen.getByRole('button', { name: 'Save' });
    await user.click(save());
    await user.type(editor, ' more');
    await waitFor(() => {
      expect(versions).toEqual([1]);
    });
    answer();
    await waitFor(() => {
      expect(save()).toBeEnabled();
    });
    expect(editor).toHaveValue('hi @Boris more');

    await user.click(save());
    await waitFor(() => {
      expect(versions).toEqual([1, 2]);
    });
    answer();
    await waitFor(() => {
      expect(editor).not.toBeInTheDocument();
    });
  });

  it('ignores the late answer of an older save', async () => {
    const versions: number[] = [];
    const answers: (() => void)[] = [];
    const { user, editor } = await editReply(`hi ${TOKEN}`, async (sent) => {
      versions.push(sent.version);
      const version = versions.length + 1;
      await new Promise<void>((resolve) => {
        answers.push(resolve);
      });
      return HttpResponse.json({ ...reply(1, sent.body), version });
    });
    const save = () => screen.getByRole('button', { name: 'Save' });
    const saved = async (count: number) => {
      await waitFor(() => {
        expect(answers).toHaveLength(count);
      });
    };
    await user.click(save());
    await saved(1);
    // An edit cancelled during its save and begun anew has a save of its own, which can overtake it.
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await openMenu(user, (await screen.findByText('@Boris')).closest('article'));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    await user.click(await screen.findByRole('button', { name: 'Save' }));
    await saved(2);
    const reopened = screen.getByRole('textbox', { name: 'Edit message' });
    await user.type(reopened, ' more');
    answers[1]!();
    await waitFor(() => {
      expect(save()).toBeEnabled();
    });
    const lateAnswer = new Promise<void>((resolve) => {
      server.events.on('response:mocked', () => {
        resolve();
      });
    });
    answers[0]!();
    await lateAnswer;
    server.events.removeAllListeners();
    await user.type(reopened, '!');
    await user.click(save());
    await saved(3);

    expect(editor).not.toBeInTheDocument();
    expect(versions).toEqual([1, 1, 3]);
    answers[2]!();
  });

  it('offers the people of the channel in the reply composer', async () => {
    serveThread(1);
    const user = userEvent.setup();
    renderWithApi(panel(null));

    await user.type(await screen.findByPlaceholderText('Reply…'), '@Bo');

    expect(await screen.findByRole('option', { name: /Boris/ })).toBeInTheDocument();
  });
});

describe('ThreadPanel: an unavailable target (UL-344)', () => {
  const unavailable = (status: 403 | 404) =>
    HttpResponse.json(
      {
        statusCode: status,
        code: status === 404 ? 'message.not_found' : 'access.forbidden',
        message: 'No access',
      },
      { status },
    );

  it.each([404, 403] as const)('says that a %s thread is not available', async (status) => {
    server.use(
      http.get('*/api/channels/:channelId/messages/:rootId/replies', () => unavailable(status)),
    );
    renderWithApi(panel(null));

    expect(await screen.findByText('This message is not available.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it.each([404, 403] as const)(
    'replaces a loaded thread when a re-read answers %s',
    async (status) => {
      let lost = false;
      server.use(
        http.get('*/api/channels/:channelId/messages/:rootId/replies', () =>
          lost
            ? unavailable(status)
            : HttpResponse.json({ root, replies: [reply(1)], hasMore: false }),
        ),
      );
      const view = renderWithApi(panel(null));
      expect(await screen.findByText('reply 1')).toBeInTheDocument();

      lost = true;
      await act(async () => {
        await view.queryClient.invalidateQueries({ queryKey: threadQueryKey(CHANNEL, ROOT) });
      });

      expect(await screen.findByText('This message is not available.')).toBeInTheDocument();
      expect(screen.queryByText('reply 1')).not.toBeInTheDocument();
      // A refusal is not a failed re-read: nothing of the thread stays interactive behind it.
      expect(screen.queryByPlaceholderText('Reply…')).not.toBeInTheDocument();
    },
  );

  it.each([404, 403] as const)(
    'does not call the linked reply missing over a thread whose re-read answers %s',
    async (status) => {
      let lost = false;
      server.use(
        http.get('*/api/channels/:channelId/messages/:rootId/replies', () =>
          lost
            ? unavailable(status)
            : HttpResponse.json({ root, replies: [reply(1)], hasMore: false }),
        ),
      );
      const view = renderWithApi(panel(replyId(20)));
      expect(await screen.findByText('reply 1')).toBeInTheDocument();
      expect(await screen.findByText(LINK_NOT_FOUND)).toBeInTheDocument();

      lost = true;
      await act(async () => {
        await view.queryClient.invalidateQueries({ queryKey: threadQueryKey(CHANNEL, ROOT) });
      });

      expect(await screen.findByText('This message is not available.')).toBeInTheDocument();
      expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();
    },
  );

  it.each([404, 403] as const)(
    'closes an open delete confirmation when a re-read answers %s',
    async (status) => {
      let lost = false;
      server.use(
        http.get('*/api/auth/me', () =>
          HttpResponse.json({ id: AUTHOR, name: 'Boris', email: 'b@example.com' }),
        ),
        http.get('*/api/workspaces/:slug/members', () =>
          HttpResponse.json([{ userId: AUTHOR, name: 'Boris', role: 'MEMBER' }]),
        ),
        http.get('*/api/channels/:channelId/messages/:rootId/replies', () =>
          lost
            ? unavailable(status)
            : HttpResponse.json({ root, replies: [reply(1)], hasMore: false }),
        ),
      );
      const user = userEvent.setup();
      const view = renderWithApi(panel(null));
      const row = (await screen.findByText('reply 1')).closest('article');
      if (!row) throw new Error('no reply row');
      await user.hover(row);
      await user.click(within(row).getByRole('button', { name: 'Message actions' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
      expect(await screen.findByRole('dialog', { name: 'Delete message' })).toBeInTheDocument();

      lost = true;
      await act(async () => {
        await view.queryClient.invalidateQueries({ queryKey: threadQueryKey(CHANNEL, ROOT) });
      });

      expect(await screen.findByText('This message is not available.')).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: 'Delete message' })).not.toBeInTheDocument();
      });
    },
  );
});

const REPLIES = '*/api/channels/:channelId/messages/:rootId/replies';
const NOT_AVAILABLE = 'This message is not available.';
const threadKey = threadQueryKey(CHANNEL, ROOT);
const threadPage = (seqs: number[], hasMore = false): GetThreadResponse => ({
  root,
  replies: seqs.map((seq) => reply(seq)),
  hasMore,
});
const refusal = () =>
  HttpResponse.json(
    { statusCode: 404, code: 'message.not_found', message: 'No access' },
    { status: 404 },
  );
/** Lets the answers that are ready reach the screen. */
const settle = (ms = 60) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

/** Answers each read of the thread by `answer`; a held one waits for its `release`. */
function answerReads(answer: (read: { after: number; index: number }) => Response) {
  const reads: number[] = [];
  const held: (() => void)[] = [];
  const state = { hold: false };
  server.use(
    http.get(REPLIES, async ({ request }) => {
      const after = Number(new URL(request.url).searchParams.get('afterThreadSeq') ?? 0);
      const index = reads.push(after) - 1;
      // Decided when it is asked: an answer is as old as its request.
      const response = answer({ after, index });
      if (state.hold) await new Promise<void>((resolve) => held.push(resolve));
      return response;
    }),
  );
  return {
    reads,
    held,
    state,
    release: () => {
      for (const resolve of held.splice(0)) resolve();
    },
  };
}

function cachedThread(seqs: number[]) {
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(threadKey, { pages: [threadPage(seqs)], pageParams: [0] });
  return queryClient;
}

describe('ThreadPanel: when a linked reply is called missing (UL-344)', () => {
  const reread = (queryClient: ReturnType<typeof createQueryClient>) =>
    act(async () => {
      await queryClient.invalidateQueries({ queryKey: threadKey });
    });

  it('reads a thread cached before the link once more, and shows the new reply', async () => {
    const { reads } = answerReads(() => HttpResponse.json(threadPage([1, 2])));
    renderWithApi(panel(replyId(2)), { queryClient: cachedThread([1]) });

    expect(screen.getByText('reply 1')).toBeInTheDocument();
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();
    expect(await screen.findByText('reply 2')).toBeInTheDocument();
    await settle();
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();
    expect(reads).toEqual([0]);
  });

  it('says so once that read has not brought the reply either', async () => {
    const thread = answerReads(() => HttpResponse.json(threadPage([1])));
    thread.state.hold = true;
    const queryClient = cachedThread([1]);
    renderWithApi(panel(replyId(2)), { queryClient });
    await waitFor(() => {
      expect(thread.held).toHaveLength(1);
    });
    // A live write meanwhile is not the answer.
    act(() => {
      applyReply(queryClient, CHANNEL, { ...reply(1), version: 2, body: 'edited' });
    });
    await screen.findByText('edited');
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();

    thread.release();
    expect(await screen.findByText(LINK_NOT_FOUND)).toBeInTheDocument();
    await settle();
    expect(thread.reads).toEqual([0]);
  });

  it.each(['connected', 'disconnected'])(
    'says nothing when the thread cannot be read, socket %s',
    async (state) => {
      const socket = getSocket();
      const connected = vi.spyOn(socket, 'connected', 'get');
      connected.mockReturnValue(state === 'connected');
      const { reads } = answerReads(() => new HttpResponse(null, { status: 500 }));
      const queryClient = cachedThread([1]);
      renderWithApi(panel(replyId(2)), { queryClient });
      await waitFor(() => {
        expect(reads.length).toBeGreaterThan(0);
      });
      await settle();
      // A live write clears the error of the read; it does not turn it into a success.
      act(() => {
        applyThreadRoot(queryClient, CHANNEL, ROOT, {
          replyCount: 1,
          lastReplyAt: root.createdAt,
          recentReplierIds: [AUTHOR],
        });
      });
      await settle();

      expect(screen.getByText('reply 1')).toBeInTheDocument();
      expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();
      // One try for a link: a failure starts no loop.
      expect(reads.filter((after) => after === 0)).toHaveLength(1);
      connected.mockRestore();
    },
  );

  it('says nothing offline, and tells what it is once the read has gone through', async () => {
    answerReads(() => HttpResponse.json(threadPage([1])));
    const queryClient = cachedThread([1]);
    await queryClient.invalidateQueries({ queryKey: threadKey, refetchType: 'none' });
    onlineManager.setOnline(false);
    renderWithApi(panel(replyId(2)), { queryClient });
    await settle();
    expect(screen.getByText('reply 1')).toBeInTheDocument();
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();

    act(() => {
      onlineManager.setOnline(true);
    });
    expect(await screen.findByText(LINK_NOT_FOUND)).toBeInTheDocument();
  });

  it('takes nothing from a read that was asked before the link', async () => {
    const thread = answerReads(({ index }) =>
      HttpResponse.json(threadPage(index < 2 ? [1] : [1, 2])),
    );
    const { queryClient, rerender } = renderWithApi(panel(null));
    await screen.findByText('reply 1');
    thread.state.hold = true;
    act(() => {
      void queryClient.invalidateQueries({ queryKey: threadKey });
    });
    await waitFor(() => {
      expect(thread.held).toHaveLength(1);
    });

    rerender(panel(replyId(2)));
    await settle();
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();
    thread.release();
    await waitFor(() => {
      expect(thread.held).toHaveLength(1);
    });
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();
    thread.release();

    expect(await screen.findByText('reply 2')).toBeInTheDocument();
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();
    expect(thread.reads).toEqual([0, 0, 0]);
  });

  it('keeps an open notice in place while the thread is read again', async () => {
    const thread = answerReads(({ index }) =>
      index === 2 ? new HttpResponse(null, { status: 500 }) : HttpResponse.json(threadPage([1])),
    );
    const { queryClient } = renderWithApi(panel(replyId(20)));
    const notice = await screen.findByText(LINK_NOT_FOUND);

    thread.state.hold = true;
    for (let read = 0; read < 2; read += 1) {
      act(() => {
        void queryClient.invalidateQueries({ queryKey: threadKey });
      });
      await waitFor(() => {
        expect(thread.held).toHaveLength(1);
      });
      expect(notice).toBeInTheDocument();
      thread.release();
      await settle();
      expect(notice).toBeInTheDocument();
    }
  });

  it('keeps an open notice while a new page of the thread is read', async () => {
    const thread = answerReads(({ after, index }) =>
      HttpResponse.json(
        index === 0 ? threadPage([1]) : after === 0 ? threadPage([1], true) : threadPage([2]),
      ),
    );
    const { queryClient } = renderWithApi(panel(replyId(20)));
    const notice = await screen.findByText(LINK_NOT_FOUND);

    await reread(queryClient);
    expect(await screen.findByText('reply 2')).toBeInTheDocument();
    expect(notice).toBeInTheDocument();
    expect(thread.reads).toEqual([0, 0, 1]);
  });

  it('keeps a dismissed notice closed through a new read, and tells a new link anew', async () => {
    answerReads(() => HttpResponse.json(threadPage([1])));
    const user = userEvent.setup();
    const { queryClient, rerender } = renderWithApi(panel(replyId(20)));
    await screen.findByText(LINK_NOT_FOUND);
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    // Not the page's body: Escape closes the panel from here.
    await waitFor(() => {
      expect(screen.getByRole('complementary', { name: 'Thread' })).toHaveFocus();
    });

    await reread(queryClient);
    await settle();
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();

    rerender(panel(replyId(21)));
    expect(await screen.findByText(LINK_NOT_FOUND)).toBeInTheDocument();
  });

  it('takes the notice away when the reply arrives after all', async () => {
    answerReads(() => HttpResponse.json(threadPage([1])));
    const { queryClient } = renderWithApi(panel(replyId(2)));
    await screen.findByText(LINK_NOT_FOUND);
    screen.getByRole('button', { name: 'Dismiss' }).focus();

    act(() => {
      applyReply(queryClient, CHANNEL, reply(2));
    });

    expect(await screen.findByText('reply 2')).toBeInTheDocument();
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();
    // The focus of the button that went does not stay on the page's body.
    await waitFor(() => {
      expect(rowOf('reply 2')).toHaveFocus();
    });
  });

  it('goes on to a later page after a background read has failed', async () => {
    let fail = false;
    const { reads } = answerReads(({ after }) => {
      if (fail && after === 0) return new HttpResponse(null, { status: 500 });
      return HttpResponse.json(after === 0 ? threadPage([1], true) : threadPage([2]));
    });
    const { queryClient, rerender } = renderWithApi(panel(null));
    await screen.findByText('reply 1');
    fail = true;
    await reread(queryClient);

    rerender(panel(replyId(2)));

    await waitFor(() => {
      expect(rowOf('reply 2')).toHaveClass('bg-brand-subtle');
    });
    expect(reads).toEqual([0, 0, 1]);
  });

  it('has its status region ready before there is something to announce', async () => {
    const thread = answerReads(() => HttpResponse.json(threadPage([1])));
    thread.state.hold = true;
    renderWithApi(panel(replyId(20)), { queryClient: cachedThread([1]) });
    const region = screen
      .getAllByRole('status')
      .find((element) => element.closest('[role="complementary"], aside') && !element.textContent);
    expect(region).toBeDefined();

    thread.release();
    await waitFor(() => {
      expect(thread.held).toHaveLength(1);
    });
    thread.release();
    expect((await screen.findByText(LINK_NOT_FOUND)).closest('[role="status"]')).toBe(region);
  });

  it('does not come over what is being pressed', async () => {
    const thread = answerReads(() => HttpResponse.json(threadPage([1])));
    thread.state.hold = true;
    renderWithApi(panel(replyId(20)), { queryClient: cachedThread([1]) });
    await waitFor(() => {
      expect(thread.held).toHaveLength(1);
    });

    fireEvent.pointerDown(screen.getByText('reply 1'), { button: 0 });
    thread.release();
    await settle();
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();

    fireEvent.pointerUp(screen.getByText('reply 1'), { button: 0 });
    expect(await screen.findByText(LINK_NOT_FOUND)).toBeInTheDocument();
  });
});

describe('ThreadPanel: the open link pressed again (UL-1080)', () => {
  /** What Next does at a press of a link to the open address. */
  const pressAgain = async () => {
    const address = `http://localhost/workspaces/team/channels/${CHANNEL}?thread=${ROOT}&message=${replyId(2)}`;
    await act(async () => {
      noteNavigation(address, 'push', { href: address });
      await Promise.resolve();
    });
    await settle();
  };
  const failure = (status: number) => new HttpResponse(null, { status });

  it('reads a page that failed once more for each press, and goes to its reply', async () => {
    let fail = true;
    const { reads } = answerReads(({ after }) => {
      if (after === 0) return HttpResponse.json(threadPage([1], true));
      return fail ? failure(429) : HttpResponse.json(threadPage([2]));
    });
    renderWithApi(panel(replyId(2)));
    await screen.findByText('reply 1');
    await settle();
    expect(reads).toEqual([0, 1]);

    await pressAgain();
    expect(reads).toEqual([0, 1, 1]);
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();

    fail = false;
    await pressAgain();
    await waitFor(() => {
      expect(rowOf('reply 2')).toHaveClass('bg-brand-subtle');
    });
    expect(reads).toEqual([0, 1, 1, 1]);
    expect(scrollIntoView.mock.instances).toEqual([rowOf('reply 2')]);
  });

  it.each([
    ['shows the reply', [1, 2]],
    ['says that it is not there', [1]],
  ])('repeats the failed re-read of a whole thread, and %s', async (_, seqs) => {
    let fail = true;
    const { reads } = answerReads(() =>
      fail ? failure(429) : HttpResponse.json(threadPage(seqs)),
    );
    renderWithApi(panel(replyId(2)), { queryClient: cachedThread([1]) });
    await waitFor(() => {
      expect(reads).toHaveLength(1);
    });
    await settle();

    await pressAgain();
    expect(reads).toEqual([0, 0]);
    expect(screen.queryByText(LINK_NOT_FOUND)).not.toBeInTheDocument();

    fail = false;
    await pressAgain();
    expect(
      await screen.findByText(seqs.includes(2) ? 'reply 2' : LINK_NOT_FOUND),
    ).toBeInTheDocument();
    expect(reads).toEqual([0, 0, 0]);
  });

  it('reads a thread again whose first read failed', async () => {
    let fail = true;
    const { reads } = answerReads(() =>
      fail ? failure(500) : HttpResponse.json(threadPage([1, 2])),
    );
    renderWithApi(panel(replyId(2)));
    await waitFor(() => {
      expect(reads).toHaveLength(1);
    });
    await settle();

    fail = false;
    await pressAgain();
    await waitFor(() => {
      expect(rowOf('reply 2')).toHaveClass('bg-brand-subtle');
    });
    expect(reads).toEqual([0, 0]);
  });

  it.each([
    ['a page', true],
    ['the whole thread', false],
  ])('does not repeat the read of %s that is still running', async (_, hasMore) => {
    const thread = answerReads(({ after }) =>
      hasMore && after === 0 ? HttpResponse.json(threadPage([1], true)) : failure(429),
    );
    renderWithApi(panel(replyId(2)), hasMore ? {} : { queryClient: cachedThread([1]) });
    await waitFor(() => {
      expect(thread.reads).toHaveLength(hasMore ? 2 : 1);
    });
    await settle();

    thread.state.hold = true;
    await pressAgain();
    expect(thread.held).toHaveLength(1);
    const asked = thread.reads.length;
    await pressAgain();
    await pressAgain();
    thread.release();
    await settle();
    expect(thread.reads).toHaveLength(asked);
  });

  it('answers a press also while the thread is read for another reason', async () => {
    const thread = answerReads(() => HttpResponse.json(threadPage([1, 2])));
    const { queryClient } = renderWithApi(panel(replyId(2)));
    await waitFor(() => {
      expect(rowOf('reply 2')).toHaveClass('bg-brand-subtle');
    });
    thread.state.hold = true;
    act(() => {
      void queryClient.invalidateQueries({ queryKey: threadKey });
    });
    await waitFor(() => {
      expect(thread.held).toHaveLength(1);
    });

    await pressAgain();
    await waitFor(() => {
      expect(scrollIntoView.mock.instances).toEqual([rowOf('reply 2'), rowOf('reply 2')]);
    });
    expect(thread.reads).toEqual([0, 0]);
    thread.release();
  });

  it('says again that the reply is absent also while the thread is read', async () => {
    const thread = answerReads(() => HttpResponse.json(threadPage([1])));
    const { queryClient } = renderWithApi(panel(replyId(2)));
    await screen.findByText(LINK_NOT_FOUND);
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    thread.state.hold = true;
    act(() => {
      void queryClient.invalidateQueries({ queryKey: threadKey });
    });
    await waitFor(() => {
      expect(thread.held).toHaveLength(1);
    });

    await pressAgain();
    expect(await screen.findByText(LINK_NOT_FOUND)).toBeInTheDocument();
    expect(thread.reads).toEqual([0, 0]);
    thread.release();
  });

  it('reads nothing for a link that names no reply of the thread', async () => {
    const { reads } = answerReads(() => HttpResponse.json(threadPage([1])));
    renderWithApi(panel(null));
    await screen.findByText('reply 1');

    await pressAgain();
    await pressAgain();
    expect(reads).toEqual([0]);
  });

  it('sends one read for each press in a refused thread, and shows nothing until one succeeds', async () => {
    let lost = true;
    const { reads } = answerReads(() => (lost ? refusal() : HttpResponse.json(threadPage([1, 2]))));
    renderWithApi(panel(replyId(2)));
    await screen.findByText(NOT_AVAILABLE);

    await pressAgain();
    expect(reads).toEqual([0, 0]);
    expect(screen.getByText(NOT_AVAILABLE)).toBeInTheDocument();

    lost = false;
    await pressAgain();
    await waitFor(() => {
      expect(rowOf('reply 2')).toHaveClass('bg-brand-subtle');
    });
    expect(reads).toEqual([0, 0, 0]);
  });

  it('scrolls once to a reply it is just about to show', async () => {
    const frames: FrameRequestCallback[] = [];
    const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      return frames.push(callback);
    });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames[id - 1] = () => undefined;
    });
    answerReads(() => HttpResponse.json(threadPage([1, 2])));
    renderWithApi(panel(replyId(2)));
    await screen.findByText('reply 2');
    await settle();
    const before = frames.length;

    await pressAgain();
    expect(frames).toHaveLength(before);
    act(() => {
      for (const frame of frames.splice(0)) frame(0);
    });
    await settle();
    expect(scrollIntoView.mock.instances).toEqual([rowOf('reply 2')]);
    request.mockRestore();
    cancel.mockRestore();
  });
});

describe('ThreadPanel: after a refusal (UL-344)', () => {
  const summary = { replyCount: 2, lastReplyAt: root.createdAt, recentReplierIds: [AUTHOR] };

  /** An open thread whose reads are refused from now on. */
  async function refusedThread(targetReplyId: string | null = null) {
    const access = { answer: refusal as () => Response };
    let lost = false;
    const thread = answerReads(() => (lost ? access.answer() : HttpResponse.json(threadPage([1]))));
    const view = renderWithApi(panel(targetReplyId));
    await screen.findByText('reply 1');
    const read = () =>
      act(async () => {
        await view.queryClient.invalidateQueries({ queryKey: threadKey });
      });
    return {
      ...view,
      thread,
      access,
      read,
      refuse: async () => {
        lost = true;
        await read();
        await screen.findByText(NOT_AVAILABLE);
      },
    };
  }

  it.each([
    [
      'a reply',
      (qc: ReturnType<typeof createQueryClient>) => {
        applyReply(qc, CHANNEL, reply(2));
      },
    ],
    [
      'a root summary',
      (qc: ReturnType<typeof createQueryClient>) => {
        applyThreadRoot(qc, CHANNEL, ROOT, summary);
      },
    ],
  ])('shows nothing of the thread for %s that comes late', async (_, write) => {
    const { queryClient, refuse } = await refusedThread();
    await refuse();

    act(() => {
      write(queryClient);
    });
    await settle();

    expect(screen.getByText(NOT_AVAILABLE)).toBeInTheDocument();
    expect(screen.queryByText(/^reply/)).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText('Reply…')).not.toBeInTheDocument();
  });

  it('shows nothing of it for an answer that was asked before', async () => {
    const { queryClient, thread, refuse } = await refusedThread();
    thread.state.hold = true;
    const late = catchUpThread(queryClient, CHANNEL, ROOT);
    await waitFor(() => {
      expect(thread.held).toHaveLength(1);
    });
    thread.state.hold = false;
    await refuse();

    thread.release();
    await act(() => late);
    await settle();

    expect(screen.getByText(NOT_AVAILABLE)).toBeInTheDocument();
    expect(screen.queryByText('reply 1')).not.toBeInTheDocument();
  });

  it('shows nothing of it when the own reply sent before is answered', async () => {
    let ack: (() => void) | undefined;
    server.use(
      http.post(REPLIES, async ({ request }) => {
        const sent = (await request.json()) as { clientMsgId: string; body: string };
        await new Promise<void>((resolve) => {
          ack = resolve;
        });
        return HttpResponse.json({ ...reply(2), ...sent }, { status: 201 });
      }),
    );
    const user = userEvent.setup();
    const { refuse } = await refusedThread();
    await user.type(screen.getByPlaceholderText('Reply…'), 'mine');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => {
      expect(ack).toBeDefined();
    });
    await refuse();

    ack?.();
    await settle();

    expect(screen.getByText(NOT_AVAILABLE)).toBeInTheDocument();
    expect(screen.queryByText('reply 1')).not.toBeInTheDocument();
  });

  it('counts a refused catch-up too, whatever a read asked before it brings', async () => {
    const { queryClient, thread, access } = await refusedThread();
    thread.state.hold = true;
    // Asked before the refusal, and answered with the thread.
    act(() => {
      void queryClient.invalidateQueries({ queryKey: threadKey });
    });
    await waitFor(() => {
      expect(thread.held).toHaveLength(1);
    });
    thread.state.hold = false;
    server.use(http.get(REPLIES, () => access.answer()));

    await act(() => catchUpThread(queryClient, CHANNEL, ROOT).catch(() => undefined));
    thread.release();
    await settle();

    expect(screen.getByText(NOT_AVAILABLE)).toBeInTheDocument();
    expect(screen.queryByText('reply 1')).not.toBeInTheDocument();
  });

  it('says that the thread did not load when the next read fails, and shows no rows', async () => {
    const { access, refuse, read } = await refusedThread();
    await refuse();
    access.answer = () => new HttpResponse(null, { status: 500 });
    await read();

    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByText('reply 1')).not.toBeInTheDocument();
  });

  it('still says that it is not available while it is read again', async () => {
    const { queryClient, thread, access, refuse } = await refusedThread();
    await refuse();
    const text = screen.getByText(NOT_AVAILABLE);
    access.answer = () => HttpResponse.json(threadPage([1]));
    thread.state.hold = true;
    act(() => {
      void queryClient.invalidateQueries({ queryKey: threadKey });
    });
    await waitFor(() => {
      expect(thread.held).toHaveLength(1);
    });
    await settle();

    expect(text).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading thread' })).not.toBeInTheDocument();
    thread.release();
    expect(await screen.findByText('reply 1')).toBeInTheDocument();
  });

  it('opens the delete confirmation without the error of one that a refusal has closed', async () => {
    server.use(
      http.get('*/api/auth/me', () =>
        HttpResponse.json({ id: AUTHOR, name: 'Boris', email: 'b@example.com' }),
      ),
      http.delete('*/api/channels/:channelId/messages/:rootId/replies/:replyId', () =>
        HttpResponse.json({ statusCode: 500 }, { status: 500 }),
      ),
    );
    const user = userEvent.setup();
    const { access, refuse, read } = await refusedThread();
    const openDialog = async () => {
      const row = rowOf('reply 1');
      if (!row) throw new Error('no reply row');
      await user.hover(row);
      await user.click(await within(row).findByRole('button', { name: 'Message actions' }));
      await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
      return within(await screen.findByRole('dialog', { name: 'Delete message' }));
    };
    const dialog = await openDialog();
    await user.click(dialog.getByRole('button', { name: 'Delete' }));
    expect(await dialog.findByRole('alert')).toBeInTheDocument();
    await refuse();
    access.answer = () => HttpResponse.json(threadPage([1]));
    await read();
    await screen.findByText('reply 1');

    expect((await openDialog()).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says at once that a reply was not deleted without a network, and closes (UL-843)', async () => {
    server.use(
      http.get('*/api/auth/me', () =>
        HttpResponse.json({ id: AUTHOR, name: 'Boris', email: 'b@example.com' }),
      ),
      http.get(REPLIES, () => HttpResponse.json(threadPage([1]))),
    );
    const user = userEvent.setup();
    renderWithApi(panel(null));
    const row = (await screen.findByText('reply 1')).closest('article')!;
    await user.hover(row);
    await user.click(await within(row).findByRole('button', { name: 'Message actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Delete message' }));
    const network = goOffline(server);
    await user.click(dialog.getByRole('button', { name: 'Delete' }));

    expect(await dialog.findByRole('alert')).toHaveTextContent("Couldn't delete the message.");
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Delete message' })).not.toBeInTheDocument();
    });
    expect(await network.comeBack()).toEqual([]);
    expect(screen.getByText('reply 1')).toBeInTheDocument();
  });

  it('shows no rows on a reopen until the new read has answered', async () => {
    const user = userEvent.setup();
    const { thread, refuse } = await refusedThread();
    await refuse();
    await user.click(screen.getByRole('button', { name: 'Toggle panel' }));
    thread.state.hold = true;
    await user.click(screen.getByRole('button', { name: 'Toggle panel' }));
    await settle();

    expect(screen.queryByText('reply 1')).not.toBeInTheDocument();
    thread.release();
    expect(await screen.findByText(NOT_AVAILABLE)).toBeInTheDocument();
  });

  it('comes back after a reconnect with the typed text, once a later read succeeds', async () => {
    const user = userEvent.setup();
    const { queryClient, access, refuse } = await refusedThread();
    const field = screen.getByPlaceholderText('Reply…');
    await user.type(field, 'my draft');
    expect(field).toHaveFocus();
    await refuse();
    // The field is gone: the panel takes the focus, so Escape still closes it.
    await waitFor(() => {
      expect(screen.getByRole('complementary', { name: 'Thread' })).toHaveFocus();
    });

    access.answer = () => HttpResponse.json(threadPage([1, 2]));
    await act(() => catchUpThread(queryClient, CHANNEL, ROOT));

    expect(await screen.findByText('reply 2')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Reply…')).toHaveValue('my draft');
  });

  it('does not bring a delete confirmation back with the thread', async () => {
    server.use(
      http.get('*/api/auth/me', () =>
        HttpResponse.json({ id: AUTHOR, name: 'Boris', email: 'b@example.com' }),
      ),
    );
    const user = userEvent.setup();
    const { access, refuse, read } = await refusedThread();
    const row = rowOf('reply 1');
    if (!row) throw new Error('no reply row');
    await user.hover(row);
    await user.click(await within(row).findByRole('button', { name: 'Message actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Delete' }));
    await screen.findByRole('dialog', { name: 'Delete message' });
    await refuse();
    await waitFor(() => {
      expect(screen.getByRole('complementary', { name: 'Thread' })).toHaveFocus();
    });

    access.answer = () => HttpResponse.json(threadPage([1]));
    await read();

    expect(await screen.findByText('reply 1')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
