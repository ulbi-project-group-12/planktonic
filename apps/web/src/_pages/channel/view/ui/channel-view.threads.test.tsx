import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GetThreadResponse, ThreadReplyResponse } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { noteNavigation } from '@/shared/config';
import { renderWithApi } from '@/shared/lib/testing';
import { resetComposerDrafts } from '../model/composer-drafts';
import { closeThread, openThread } from '../model/thread';
import { ChannelView } from './channel-view';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ME = '00000000-0000-7000-8000-000000000004';
const ROOT_A = '00000000-0000-7000-8000-00000000000a';
const ROOT_B = '00000000-0000-7000-8000-00000000000b';
const MISSING_REPLY = '00000000-0000-7000-8000-0000000000c1';

const message = {
  channelId: CHANNEL,
  authorId: ME,
  createdAt: '2026-12-10T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
};

const replyOf = (rootId: string): ThreadReplyResponse => ({
  ...message,
  id: rootId.replace('8000-', '8001-'),
  clientMsgId: rootId.replace('8000-', '8002-'),
  body: rootId === ROOT_A ? 'reply in A' : 'reply in B',
  parentId: rootId,
  threadSeq: 1,
});

const threadOf = (rootId: string): GetThreadResponse => ({
  root: { ...message, id: rootId, clientMsgId: rootId, seq: '1', body: 'root' },
  replies: [replyOf(rootId)],
  hasMore: false,
});

/** The PATCH of a reply waits here until the test answers it. */
let answerSave: (() => void) | undefined;

beforeEach(() => {
  resetComposerDrafts();
  answerSave = undefined;
  (Element.prototype as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
  window.history.replaceState(null, '', `/workspaces/team/channels/${CHANNEL}`);
  server.use(
    http.get('*/api/auth/me', () =>
      HttpResponse.json({ id: ME, name: 'Me', email: 'me@example.com' }),
    ),
    http.get('*/api/workspaces/:slug/members', () =>
      HttpResponse.json([{ userId: ME, name: 'Me', role: 'MEMBER' }]),
    ),
    http.get('*/api/workspaces/:slug/channels/:channelId', () =>
      HttpResponse.json({
        id: CHANNEL,
        name: 'general',
        description: '',
        type: 'PUBLIC',
        archivedAt: null,
        canManageChannel: false,
      }),
    ),
    http.get('*/api/channels/:channelId/messages/:rootId/replies', ({ params }) =>
      HttpResponse.json(threadOf(String(params.rootId))),
    ),
    http.patch(
      '*/api/channels/:channelId/messages/:rootId/replies/:id',
      async ({ params, request }) => {
        const { body } = (await request.json()) as { body: string };
        await new Promise<void>((resolve) => {
          answerSave = resolve;
        });
        return HttpResponse.json({ ...replyOf(String(params.rootId)), body, version: 2 });
      },
    ),
  );
});

afterEach(() => {
  act(() => {
    closeThread();
  });
});

function open(rootId: string) {
  act(() => {
    openThread(CHANNEL, rootId);
  });
}

const thread = () => within(screen.getByRole('complementary', { name: 'Thread' }));

async function startEdit(user: ReturnType<typeof userEvent.setup>, text: string, typed: string) {
  const row = (await thread().findByText(text)).closest('article');
  if (!row) throw new Error('no reply row');
  await user.hover(row);
  await user.click(within(row).getByRole('button', { name: 'Message actions' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Edit' }));
  await user.type(thread().getByRole('textbox', { name: 'Edit message' }), typed);
}

describe('ChannelView: unfinished edits of replies (UL-841)', () => {
  it('keeps each thread its own edit, whichever save answers late', async () => {
    // Two panels, menus and edits are real user interaction here; a parallel run can need more
    // than the five-second default even though every answer is under the test's control.
    const errors = vi.spyOn(console, 'error');
    const user = userEvent.setup();
    const { queryClient } = renderWithApi(<ChannelView workspaceSlug="team" channelId={CHANNEL} />);
    await screen.findByRole('heading', { level: 1, name: 'general' });

    open(ROOT_A);
    await startEdit(user, 'reply in A', ' (A)');
    await user.click(thread().getByRole('button', { name: 'Save' }));

    // The edit of A is not shown in B, and does not keep B's replies from being edited.
    open(ROOT_B);
    expect(await thread().findByText('reply in B')).toBeInTheDocument();
    expect(thread().queryByRole('textbox', { name: 'Edit message' })).not.toBeInTheDocument();
    await startEdit(user, 'reply in B', ' (B)');

    open(ROOT_A);
    expect(await thread().findByDisplayValue('reply in A (A)')).toBeInTheDocument();
    open(ROOT_B);
    await waitFor(() => {
      expect(answerSave).toBeDefined();
    });
    answerSave?.();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(await thread().findByDisplayValue('reply in B (B)')).toBeInTheDocument();
    open(ROOT_A);
    expect(await thread().findByText('reply in A (A)')).toBeInTheDocument();
    expect(thread().queryByRole('textbox', { name: 'Edit message' })).not.toBeInTheDocument();

    // The controls of the header are siblings, each with a key of its own.
    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
    errors.mockRestore();
  }, 15_000);
});

describe('ChannelView: a thread link (UL-344)', () => {
  const openLinkedThread = async (replyId: string) => {
    window.history.replaceState(
      null,
      '',
      `/workspaces/team/channels/${CHANNEL}?thread=${ROOT_A}&message=${replyId}`,
    );
    renderWithApi(<ChannelView workspaceSlug="team" channelId={CHANNEL} />);
    const panel = await screen.findByRole('complementary', { name: 'Thread' });
    expect(await within(panel).findByText('reply in A')).toBeInTheDocument();
    return within(panel);
  };

  it('opens the thread of the address on its linked reply', async () => {
    const panel = await openLinkedThread(replyOf(ROOT_A).id);

    const row = panel.getByText('reply in A').closest('article');
    await waitFor(() => {
      expect(row).toHaveClass('bg-brand-subtle');
    });
    expect(panel.queryByText(/^This message was not found/)).not.toBeInTheDocument();
  });

  it('says inside the opened thread when its linked reply is absent', async () => {
    const panel = await openLinkedThread(MISSING_REPLY);

    const notice = await panel.findByText(/^This message was not found/);
    expect(notice.closest('[role="log"]')).toBeNull();
    expect(panel.getByText('reply in A')).toBeInTheDocument();
  });

  /** What Next does at a press of a link to the open address. */
  const pressAgain = () =>
    act(async () => {
      noteNavigation(window.location.href, 'push', window.location);
      await Promise.resolve();
    });

  it('goes to the linked reply again when its link is pressed again (UL-1080)', async () => {
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView');
    const toReply = () =>
      scrolled.mock.contexts.filter(
        (row) => (row as HTMLElement).dataset.messageId === replyOf(ROOT_A).id,
      );
    const panel = await openLinkedThread(replyOf(ROOT_A).id);
    await waitFor(() => {
      expect(toReply()).toHaveLength(1);
    });
    await pressAgain();
    await waitFor(() => {
      expect(toReply()).toHaveLength(2);
    });
    expect(panel.getByText('reply in A').closest('article')).toHaveClass('bg-brand-subtle');
    scrolled.mockRestore();
  });

  it('says again that the linked reply is absent (UL-1080)', async () => {
    const panel = await openLinkedThread(MISSING_REPLY);
    await panel.findByText(/^This message was not found/);
    await userEvent.click(panel.getByRole('button', { name: 'Dismiss' }));
    expect(panel.queryByText(/^This message was not found/)).not.toBeInTheDocument();
    await pressAgain();
    expect(await panel.findByText(/^This message was not found/)).toBeInTheDocument();
  });
});
