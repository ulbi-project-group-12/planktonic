import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import type { GetThreadResponse, ThreadReplyResponse } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from '@/shared/lib/testing';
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

function panel(targetReplyId: string | null) {
  return (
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
  );
}

const rowOf = (text: string) => screen.getByText(text).closest('article');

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

    await waitFor(() => {
      expect(rowOf('reply 5')).toHaveFocus();
    });
    expect(rowOf('reply 5')).toHaveClass('bg-brand-subtle');
    expect(rowOf('reply 4')).not.toHaveClass('bg-brand-subtle');
    expect(scrollIntoView.mock.instances).toEqual([rowOf('reply 5')]);
    // No page past the one that holds the reply.
    expect(asked).toEqual([0, 2, 4]);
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

  it('shows a mention by name, in the reply and in its editor, and saves it as a mention', async () => {
    const token = `<@${AUTHOR}>`;
    const bodies: unknown[] = [];
    server.use(
      http.get('*/api/auth/me', () =>
        HttpResponse.json({ id: AUTHOR, name: 'Boris', email: 'b@example.com' }),
      ),
      http.get('*/api/workspaces/:slug/members', () =>
        HttpResponse.json([{ userId: AUTHOR, name: 'Boris', role: 'MEMBER' }]),
      ),
      http.get('*/api/channels/:channelId/messages/:rootId/replies', () =>
        HttpResponse.json({ root, replies: [reply(1, `hi ${token}`)], hasMore: false }),
      ),
      http.patch('*/api/channels/:channelId/messages/:rootId/replies/:id', async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json({ ...reply(1, `hello ${token}`), version: 2 });
      }),
    );
    const user = userEvent.setup();
    renderWithApi(panel(null));

    const row = (await screen.findByText('@Boris')).closest('article');
    if (!row) throw new Error('no reply row');
    await user.hover(row);
    await user.click(within(row).getByRole('button', { name: 'Message actions' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
    const editor = screen.getByDisplayValue('hi @Boris');
    await user.type(editor, 'hello', { initialSelectionStart: 0, initialSelectionEnd: 2 });
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(bodies).toEqual([{ body: `hello ${token}`, version: 1 }]);
    });
  });

  it('offers the people of the channel in the reply composer', async () => {
    serveThread(1);
    const user = userEvent.setup();
    renderWithApi(panel(null));

    await user.type(await screen.findByPlaceholderText('Reply…'), '@Bo');

    expect(await screen.findByRole('option', { name: /Boris/ })).toBeInTheDocument();
  });
});
