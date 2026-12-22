import { describe, expect, it, vi } from 'vitest';
import type { ThreadReplyResponse } from '@app/contracts';
import { renderWithApi } from '@/shared/lib/testing';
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

const panel = () => (
  <ThreadPanel
    workspaceSlug="team"
    channelId={CHANNEL}
    rootId={ROOT}
    isArchived={false}
    canModerate={false}
    targetReplyId={TARGET}
    editing={null}
    onEditChange={() => undefined}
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
});
