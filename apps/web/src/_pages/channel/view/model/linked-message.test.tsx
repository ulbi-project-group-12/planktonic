import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import type { MessageResponse } from '@app/contracts';
import { createQueryClient } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { useLinkedMessage } from './linked-message';
import { noteMessageChange } from './message-copies';

const CHANNEL = '019a8f00-0000-7000-8000-0000000000c1';
const LINKED = '30000000-0000-7000-8000-000000000001';

const copy = (id: string, version: number): MessageResponse => ({
  id,
  seq: '1',
  channelId: CHANNEL,
  authorId: 'a',
  clientMsgId: id,
  body: 'text',
  createdAt: '2026-12-01T00:00:00.000Z',
  version,
  editedAt: null,
  deletedAt: null,
  deletedByModerator: false,
});

/** The lookup of a link in a channel whose feed does not hold the message. */
function setup(status: number, code: string) {
  server.use(
    http.get(`*/api/channels/${CHANNEL}/messages`, () =>
      HttpResponse.json({ statusCode: status, code, message: 'no', error: 'no' }, { status }),
    ),
  );
  const queryClient = createQueryClient({ retry: false });
  const target = { key: LINKED, messageId: LINKED };
  const { result, unmount } = renderHook(
    () =>
      useLinkedMessage({
        channelId: CHANNEL,
        target,
        shown: false,
        feedLoaded: true,
        feedReady: true,
        refused: false,
      }),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    },
  );
  const note = (id: string, version: number) => {
    noteMessageChange(queryClient, CHANNEL, copy(id, version));
  };
  return { result, unmount, note };
}

describe('useLinkedMessage: what changes while an answer is on its way', () => {
  it('is kept until the last attempt has failed, and again from a Retry on', async () => {
    const { result, unmount, note } = setup(500, 'internal.unexpected');
    note('a', 2);
    note('a', 3);
    expect(result.current.changes()).toEqual([copy('a', 3)]);
    await waitFor(() => {
      expect(result.current.notice).toBe('failed');
      expect(result.current.retrying).toBe(false);
    });
    note('b', 2);
    expect(result.current.changes()).toEqual([]);

    act(() => {
      result.current.retry();
      // At once: the request is already on its way.
      note('c', 2);
    });
    expect(result.current.changes()).toEqual([copy('c', 2)]);
    await waitFor(() => {
      expect(result.current.changes()).toEqual([]);
    });
    act(() => {
      result.current.retry();
    });
    note('d', 2);
    act(() => {
      result.current.close();
    });
    expect(result.current.changes()).toEqual([]);
    unmount();
  });

  it('is not kept once the feed is closed', () => {
    const { result, unmount, note } = setup(500, 'internal.unexpected');
    note('a', 2);
    const { changes } = result.current;
    expect(changes()).toEqual([copy('a', 2)]);

    unmount();
    note('b', 2);

    expect(changes()).toEqual([]);
  });

  it('is not kept for a message that does not exist', async () => {
    const { result, note } = setup(404, 'message.not_found');
    note('a', 2);
    await waitFor(() => {
      expect(result.current.notice).toBe('notFound');
    });
    note('b', 2);
    expect(result.current.changes()).toEqual([]);
  });
});
