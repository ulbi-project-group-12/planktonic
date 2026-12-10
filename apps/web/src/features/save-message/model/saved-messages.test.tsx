import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { createQueryClient, getSavedMessageListInChannelQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { useSavedMessageIds, useToggleSavedMessage } from './saved-messages';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const SAVED = '00000000-0000-7000-8000-00000000000a';
const OTHER = '00000000-0000-7000-8000-00000000000b';

function wrapperWith() {
  const queryClient = createQueryClient({ retry: false });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  return { queryClient, wrapper };
}

describe('saved messages (UL-250)', () => {
  it('reads the channel’s saved ids as a set', async () => {
    server.use(
      http.get(`*/api/channels/${CHANNEL}/saved-messages`, () =>
        HttpResponse.json({ messageIds: [SAVED] }),
      ),
    );
    const { wrapper } = wrapperWith();
    const { result } = renderHook(() => useSavedMessageIds(CHANNEL), { wrapper });
    await waitFor(() => {
      expect(result.current.has(SAVED)).toBe(true);
    });
    expect(result.current.has(OTHER)).toBe(false);
  });

  it('marks a message at once and keeps it after the save succeeds', async () => {
    let saved: string[] = [SAVED];
    server.use(
      http.get(`*/api/channels/${CHANNEL}/saved-messages`, () =>
        HttpResponse.json({ messageIds: saved }),
      ),
      http.put(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, () => {
        saved = [OTHER, ...saved];
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const { wrapper, queryClient } = wrapperWith();
    const { result } = renderHook(
      () => ({ ids: useSavedMessageIds(CHANNEL), toggle: useToggleSavedMessage() }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.ids.has(SAVED)).toBe(true);
    });

    act(() => {
      result.current.toggle.mutate({ channelId: CHANNEL, messageId: OTHER, saved: true });
    });
    await waitFor(() => {
      expect(result.current.ids.has(OTHER)).toBe(true);
    });
    await waitFor(() => {
      expect(result.current.toggle.isSuccess).toBe(true);
    });
    expect(queryClient.getQueryData(getSavedMessageListInChannelQueryKey(CHANNEL))).toEqual({
      messageIds: [OTHER, SAVED],
    });
  });

  it('rolls the mark back when the request fails', async () => {
    server.use(
      http.get(`*/api/channels/${CHANNEL}/saved-messages`, () =>
        HttpResponse.json({ messageIds: [SAVED] }),
      ),
      http.delete(`*/api/channels/${CHANNEL}/messages/${SAVED}/saved`, () =>
        HttpResponse.json({ statusCode: 500, code: 'internal' }, { status: 500 }),
      ),
    );
    const { wrapper } = wrapperWith();
    const { result } = renderHook(
      () => ({ ids: useSavedMessageIds(CHANNEL), toggle: useToggleSavedMessage() }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.ids.has(SAVED)).toBe(true);
    });

    act(() => {
      result.current.toggle.mutate({ channelId: CHANNEL, messageId: SAVED, saved: false });
    });
    await waitFor(() => {
      expect(result.current.toggle.isError).toBe(true);
    });
    expect(result.current.ids.has(SAVED)).toBe(true);
  });
});
