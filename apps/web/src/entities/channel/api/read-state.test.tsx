import { waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import type { ListChannelsResponse, ListDirectMessagesResponse } from '@app/contracts';
import { server } from '@/shared/api-mocks-node';
import { getChannelListDirectMessagesQueryKey, getChannelListQueryKey } from '@/shared/api';
import { createQueryClient } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { applyChannelRead, findChannelUnread, useMarkChannelRead } from './read-state';

const SLUG = 'read-state-test';
const CHANNEL_ID = '019a8f00-0000-7000-8000-0000000000c1';
const OTHER_ID = '019a8f00-0000-7000-8000-0000000000c2';
const PEER = '019a8f00-0000-7000-8000-000000000004';

function channel(id: string, lastReadSeq: string, unreadCount: number) {
  return {
    id,
    name: id === CHANNEL_ID ? 'general' : 'random',
    description: '',
    type: 'PUBLIC' as const,
    archivedAt: null,
    lastReadSeq,
    unreadCount,
  };
}

function Reader({ channelId, seq }: { channelId: string; seq: string | undefined }) {
  useMarkChannelRead(SLUG, channelId, seq);
  return null;
}

function recordMarks() {
  const marks: { channelId: string; seq: string }[] = [];
  server.use(
    http.post('*/api/channels/:channelId/read', async ({ params, request }) => {
      const { seq } = (await request.json()) as { seq: string };
      const channelId = String(params.channelId);
      marks.push({ channelId, seq });
      return HttpResponse.json({ channelId, lastReadSeq: seq, unreadCount: 0 });
    }),
  );
  return marks;
}

describe('useMarkChannelRead', () => {
  afterEach(() => {
    server.resetHandlers();
  });

  it('marks the open channel read up to its newest seq, once per new seq', async () => {
    const marks = recordMarks();
    const { rerender } = renderWithApi(<Reader channelId={CHANNEL_ID} seq={undefined} />);
    rerender(<Reader channelId={CHANNEL_ID} seq="5" />);
    await waitFor(() => {
      expect(marks).toEqual([{ channelId: CHANNEL_ID, seq: '5' }]);
    });

    // A re-render with the same seq, or an older one, sends nothing.
    rerender(<Reader channelId={CHANNEL_ID} seq="5" />);
    rerender(<Reader channelId={CHANNEL_ID} seq="3" />);
    rerender(<Reader channelId={CHANNEL_ID} seq="6" />);
    // Another channel starts over: its seq has nothing to do with the first one's.
    rerender(<Reader channelId={OTHER_ID} seq="2" />);
    // The requests run side by side, so they may reach the server in any order.
    await waitFor(() => {
      expect(marks).toHaveLength(3);
    });
    expect(marks).toEqual(
      expect.arrayContaining([
        { channelId: CHANNEL_ID, seq: '5' },
        { channelId: CHANNEL_ID, seq: '6' },
        { channelId: OTHER_ID, seq: '2' },
      ]),
    );
  });

  it('clears the badge of the channel in the cached sidebar lists', async () => {
    recordMarks();
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey(SLUG, 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [
      channel(CHANNEL_ID, '1', 4),
      channel(OTHER_ID, '0', 2),
    ]);
    renderWithApi(<Reader channelId={CHANNEL_ID} seq="5" />, { queryClient });

    await waitFor(() => {
      expect(queryClient.getQueryData<ListChannelsResponse>(listKey)).toEqual([
        channel(CHANNEL_ID, '5', 0),
        channel(OTHER_ID, '0', 2),
      ]);
    });
  });
});

describe('applyChannelRead', () => {
  it('updates DMs too, and never moves a pointer back', () => {
    const queryClient = createQueryClient({ retry: false });
    const dmsKey = getChannelListDirectMessagesQueryKey(SLUG);
    const dm = {
      channelId: CHANNEL_ID,
      peer: { userId: PEER, name: 'Boris', active: true },
      lastReadSeq: '7',
      unreadCount: 3,
    };
    queryClient.setQueryData<ListDirectMessagesResponse>(dmsKey, [dm]);

    // A late answer to an older mark: the list already knows more.
    applyChannelRead(queryClient, SLUG, {
      channelId: CHANNEL_ID,
      lastReadSeq: '6',
      unreadCount: 4,
    });
    expect(queryClient.getQueryData(dmsKey)).toEqual([dm]);

    applyChannelRead(queryClient, SLUG, {
      channelId: CHANNEL_ID.toUpperCase(),
      lastReadSeq: '10',
      unreadCount: 0,
    });
    expect(queryClient.getQueryData(dmsKey)).toEqual([
      { ...dm, lastReadSeq: '10', unreadCount: 0 },
    ]);

    // Another workspace's lists are left alone.
    applyChannelRead(queryClient, 'elsewhere', {
      channelId: CHANNEL_ID,
      lastReadSeq: '20',
      unreadCount: 0,
    });
    expect(queryClient.getQueryData(dmsKey)).toEqual([
      { ...dm, lastReadSeq: '10', unreadCount: 0 },
    ]);
  });
});

describe('findChannelUnread (UL-233)', () => {
  it('reads the channel from whichever list of the workspace has it, case-insensitively', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData<ListDirectMessagesResponse>(
      getChannelListDirectMessagesQueryKey(SLUG),
      [
        {
          channelId: CHANNEL_ID.toUpperCase(),
          peer: { userId: PEER, name: 'Boris', active: true },
          lastReadSeq: '7',
          unreadCount: 3,
        },
      ],
    );

    expect(findChannelUnread(queryClient, SLUG, CHANNEL_ID)).toEqual({
      lastReadSeq: '7',
      unreadCount: 3,
    });
  });

  it('is undefined for a channel no loaded list has, and for another workspace', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData<ListDirectMessagesResponse>(
      getChannelListDirectMessagesQueryKey(SLUG),
      [
        {
          channelId: CHANNEL_ID,
          peer: { userId: PEER, name: 'Boris', active: true },
          lastReadSeq: '7',
          unreadCount: 3,
        },
      ],
    );

    expect(findChannelUnread(queryClient, SLUG, OTHER_ID)).toBeUndefined();
    expect(findChannelUnread(queryClient, 'other-workspace', CHANNEL_ID)).toBeUndefined();
  });
});
