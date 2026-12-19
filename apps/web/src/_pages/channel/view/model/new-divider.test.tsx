import { act, renderHook } from '@testing-library/react';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import type { ListChannelsResponse, MessageResponse } from '@app/contracts';
import { applyChannelRead } from '@/entities/channel';
import { createQueryClient, getChannelListQueryKey } from '@/shared/api';
import { dividerRowKey, useNewMessagesDivider } from './new-divider';
import type { FeedRow } from './outgoing-messages';

const GENERAL = '019a8f00-0000-7000-8000-0000000000a1';
const RANDOM = '019a8f00-0000-7000-8000-0000000000a2';
const LIST_KEY = getChannelListQueryKey('team', 'WEB');

function channel(id: string, lastReadSeq: string, unreadCount: number) {
  return {
    id,
    name: id,
    description: '',
    type: 'PUBLIC' as const,
    archivedAt: null,
    lastReadSeq,
    unreadCount,
    mentionCount: 0,
  };
}

function renderDivider(queryClient: QueryClient, channelId: string) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return renderHook(({ id }: { id: string }) => useNewMessagesDivider(id), {
    wrapper,
    initialProps: { id: channelId },
  });
}

const AUTHOR = '019a8f00-0000-7000-8000-0000000000b1';
const ME = '019a8f00-0000-7000-8000-0000000000b2';

function confirmed(seq: string, authorId = AUTHOR): FeedRow {
  return { status: 'confirmed', key: `m${seq}`, message: { seq, authorId } as MessageResponse };
}

describe('useNewMessagesDivider (UL-232)', () => {
  it('freezes above the first unread at opening: reading does not move it', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData<ListChannelsResponse>(LIST_KEY, [
      channel(GENERAL, '7', 3),
      channel(RANDOM, '2', 0),
    ]);
    const { result, rerender } = renderDivider(queryClient, GENERAL);
    expect(result.current).toBe('8');

    act(() => {
      applyChannelRead(queryClient, { channelId: GENERAL, lastReadSeq: '10', unreadCount: 0 });
    });
    expect(result.current).toBe('8');

    // Another channel with nothing unread: no divider.
    rerender({ id: RANDOM });
    expect(result.current).toBeNull();

    // Back again is a new opening: everything is read now.
    rerender({ id: GENERAL });
    expect(result.current).toBeNull();
  });

  it('waits for the sidebar list when the channel opens first', () => {
    const queryClient = createQueryClient({ retry: false });
    const { result } = renderDivider(queryClient, GENERAL);
    expect(result.current).toBeUndefined();

    act(() => {
      queryClient.setQueryData<ListChannelsResponse>(LIST_KEY, [channel(GENERAL, '4', 2)]);
    });
    expect(result.current).toBe('5');

    act(() => {
      queryClient.setQueryData<ListChannelsResponse>(LIST_KEY, [channel(GENERAL, '6', 0)]);
    });
    expect(result.current).toBe('5');
  });
});

describe('dividerRowKey', () => {
  const rows = [confirmed('3'), confirmed('4'), confirmed('5')];

  it('stands above the first message at or after the frozen seq', () => {
    expect(dividerRowKey(rows, '4', true)).toBe('m4');
    // Seqs of deleted messages stay, but a gap in what is loaded still finds the next one.
    expect(dividerRowKey([confirmed('3'), confirmed('6')], '4', true)).toBe('m6');
  });

  it('is not shown when the boundary is outside what is loaded', () => {
    expect(dividerRowKey(rows, '3', true)).toBeUndefined();
    expect(dividerRowKey(rows, '9', false)).toBeUndefined();
    expect(dividerRowKey(rows, null, false)).toBeUndefined();
    expect(dividerRowKey(rows, undefined, false)).toBeUndefined();
  });

  it('is shown above the very first message when there is no older history', () => {
    expect(dividerRowKey(rows, '1', false)).toBe('m3');
  });

  it('advances over contiguous own rows after the pointer: they were never unread', () => {
    expect(
      dividerRowKey(
        [confirmed('3'), confirmed('4', ME), confirmed('5', ME), confirmed('6')],
        '4',
        true,
        ME,
      ),
    ).toBe('m6');
  });

  it('does not advance over own rows across an unloaded gap', () => {
    expect(dividerRowKey([confirmed('3'), confirmed('4', ME), confirmed('6')], '4', true, ME)).toBe(
      'm4',
    );
  });
});
