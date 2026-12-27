import { useState } from 'react';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import {
  type GetThreadResponse,
  MESSAGE_BODY_MAX_LENGTH,
  type ThreadReplyResponse,
} from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
import { threadQueryKey } from '../model/thread';
import { type ReplyEdit, ThreadPanel } from './thread-panel';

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

/** The panel under its owner, which keeps the edit while "Toggle panel" closes it. */
function Host({ targetReplyId }: { targetReplyId: string | null }) {
  const [open, setOpen] = useState(true);
  const [editing, setEditing] = useState<ReplyEdit | null>(null);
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
          editing={editing}
          onEditChange={setEditing}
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
  (Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
  scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView');
});

afterEach(() => {
  scrollIntoView.mockRestore();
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
    // The panel opened anew does not know of the save in flight, so a second one can overtake it.
    await toggle(user);
    await toggle(user);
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
