import { renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ListChannelsResponse } from '@app/contracts';
import { QueryClientProvider } from '@tanstack/react-query';
import { server } from '@/shared/api-mocks-node';
import { createQueryClient, getChannelListQueryKey } from '@/shared/api';
import { useSendChannelRead } from './read-state';

const CHANNEL_ID = '019a8f00-0000-7000-8000-0000000000c1';
const OTHER_ID = '019a8f00-0000-7000-8000-0000000000c2';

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

describe('useSendChannelRead (UL-229)', () => {
  afterEach(() => {
    server.resetHandlers();
  });

  it('posts the mark and writes the stored state into the cached lists', async () => {
    const marks: { channelId: string; seq: string }[] = [];
    server.use(
      http.post('*/api/channels/:channelId/read', async ({ params, request }) => {
        const { seq } = (await request.json()) as { seq: string };
        const channelId = String(params.channelId);
        marks.push({ channelId, seq });
        return HttpResponse.json({ channelId, lastReadSeq: seq, unreadCount: 0 });
      }),
    );
    const queryClient = createQueryClient({ retry: false });
    const listKey = getChannelListQueryKey('team', 'WEB');
    queryClient.setQueryData<ListChannelsResponse>(listKey, [
      channel(CHANNEL_ID, '1', 4),
      channel(OTHER_ID, '0', 2),
    ]);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result, rerender } = renderHook(() => useSendChannelRead(), { wrapper });
    const first = result.current;
    rerender();
    expect(result.current).toBe(first);

    await result.current(CHANNEL_ID, '5');
    await waitFor(() => {
      expect(queryClient.getQueryData<ListChannelsResponse>(listKey)).toEqual([
        channel(CHANNEL_ID, '5', 0),
        channel(OTHER_ID, '0', 2),
      ]);
    });
    expect(marks).toEqual([{ channelId: CHANNEL_ID, seq: '5' }]);
  });
});
