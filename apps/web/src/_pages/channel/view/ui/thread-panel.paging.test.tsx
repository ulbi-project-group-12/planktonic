import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ThreadReplyResponse } from '@app/contracts';
import { act, screen, waitFor } from '@testing-library/react';
import { renderWithApi } from '@/shared/lib/testing';
import { resetComposerDrafts } from '../model/composer-drafts';
import { setReplyEdit } from '../model/kept-texts';
import { useThread } from '../model/thread';
import { ThreadPanel } from './thread-panel';

// The read of the thread is played by hand here: which renders a real one gives depends on timing.
vi.mock('../model/thread', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../model/thread')>()),
  useThread: vi.fn(),
}));

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const ROOT = '00000000-0000-7000-8000-000000000003';
const TARGET = '00000000-0000-7000-8000-000000000109';

const reply = (threadSeq: number): ThreadReplyResponse => ({
  id: `00000000-0000-7000-8000-00000000010${String(threadSeq)}`,
  clientMsgId: `00000000-0000-7000-8000-00000000020${String(threadSeq)}`,
  channelId: CHANNEL,
  authorId: ROOT,
  parentId: ROOT,
  threadSeq,
  body: `reply ${String(threadSeq)}`,
  createdAt: '2026-12-10T10:00:00.000Z',
  version: 1,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
});

const panel = (targetReplyId: string | null = TARGET) => (
  <ThreadPanel
    workspaceSlug="team"
    channelId={CHANNEL}
    rootId={ROOT}
    isArchived={false}
    canModerate={false}
    targetReplyId={targetReplyId}
  />
);

describe('ThreadPanel: reading on to a linked reply (UL-841)', () => {
  it('asks for the next page also when a read starts and ends within one render', () => {
    const fetchNextPage = vi.fn();
    // `isFetching` is false in every render: the answer was that fast.
    const loaded = (count: number) => {
      vi.mocked(useThread).mockReturnValue({
        data: {
          root: undefined,
          replies: Array.from({ length: count }, (_, index) => reply(index + 1)),
        },
        hasNextPage: true,
        isFetching: false,
        isFetchNextPageError: false,
        fetchNextPage,
      } as unknown as ReturnType<typeof useThread>);
    };
    loaded(1);
    const { rerender } = renderWithApi(panel());
    expect(fetchNextPage).toHaveBeenCalledTimes(1);

    loaded(2);
    rerender(panel());

    expect(fetchNextPage).toHaveBeenCalledTimes(2);
  });

  it('shows a linked reply that is being edited: its open editor', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    vi.mocked(useThread).mockReturnValue({
      data: { root: { ...reply(1), id: ROOT, body: 'root' }, replies: [reply(1), reply(2)] },
      hasNextPage: true,
      isFetching: false,
      isFetchNextPageError: false,
      fetchNextPage: vi.fn(),
    } as unknown as ReturnType<typeof useThread>);
    const edited = reply(2);
    const { rerender } = renderWithApi(panel(null));
    act(() => {
      setReplyEdit(ROOT, {
        session: 1,
        channelId: CHANNEL,
        reply: edited,
        text: 'draft',
        picks: [],
        initialText: edited.body,
        saving: null,
        error: null,
      });
    });
    onTestFinished(resetComposerDrafts);
    rerender(panel(edited.id));

    const editor = screen.getByRole('textbox', { name: 'Edit message' });
    await waitFor(() => {
      expect(editor).toHaveFocus();
    });
    expect(scrollIntoView.mock.instances).toEqual([editor.closest('[data-message-id]')]);
  });

  it('marks no reply as shown whose row was not there, and never jumps to it later', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    // Without its root the panel renders no replies.
    const loaded = (root: object | undefined) => {
      vi.mocked(useThread).mockReturnValue({
        data: { root, replies: [reply(1)] },
        hasNextPage: true,
        isFetching: false,
        isFetchNextPageError: false,
        fetchNextPage: vi.fn(),
      } as unknown as ReturnType<typeof useThread>);
    };
    const frame = () => act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
    loaded(undefined);
    const { rerender } = renderWithApi(panel(reply(1).id));
    await frame();

    loaded({ ...reply(1), id: ROOT, body: 'root' });
    rerender(panel(reply(1).id));
    await frame();

    expect(screen.getByText('reply 1').closest('article')).not.toHaveClass('bg-brand-subtle');
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
