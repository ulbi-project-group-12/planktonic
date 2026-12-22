import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createQueryClient, getSavedMessageListInChannelQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { useSavedMessageIds, useToggleSavedMessage } from './saved-messages';
import {
  holdAnswer,
  holdCancelQueries,
  leaveFromAnotherTab,
  startTestSession,
} from '@/shared/lib/testing';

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

  it('marks a message before the server answers, and keeps it after the save succeeds', async () => {
    let release: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      release = resolve;
    });
    let saved: string[] = [SAVED];
    server.use(
      http.get(`*/api/channels/${CHANNEL}/saved-messages`, () =>
        HttpResponse.json({ messageIds: saved }),
      ),
      http.put(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, async () => {
        await answered;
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
    // The PUT is still held: only the optimistic update can have marked it.
    await waitFor(() => {
      expect(result.current.ids.has(OTHER)).toBe(true);
    });
    expect(result.current.toggle.isPending).toBe(true);

    release();
    await waitFor(() => {
      expect(result.current.toggle.isSuccess).toBe(true);
    });
    await waitFor(() => {
      expect(queryClient.getQueryData(getSavedMessageListInChannelQueryKey(CHANNEL))).toEqual({
        messageIds: [OTHER, SAVED],
      });
    });
  });

  it('writes no list for a channel whose saves were never loaded', async () => {
    server.use(
      http.delete(`*/api/channels/${CHANNEL}/messages/${SAVED}/saved`, () =>
        HttpResponse.json({ statusCode: 500, code: 'internal' }, { status: 500 }),
      ),
    );
    const { wrapper, queryClient } = wrapperWith();
    const { result } = renderHook(() => useToggleSavedMessage(), { wrapper });

    act(() => {
      result.current.mutate({ channelId: CHANNEL, messageId: SAVED, saved: false });
    });
    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect(queryClient.getQueryData(getSavedMessageListInChannelQueryKey(CHANNEL))).toBeUndefined();
  });

  it('rolls the mark back when the request fails', async () => {
    let fail: () => void = () => undefined;
    const failLater = new Promise<void>((resolve) => {
      fail = resolve;
    });
    server.use(
      http.get(`*/api/channels/${CHANNEL}/saved-messages`, () =>
        HttpResponse.json({ messageIds: [SAVED] }),
      ),
      http.delete(`*/api/channels/${CHANNEL}/messages/${SAVED}/saved`, async () => {
        await failLater;
        return HttpResponse.json({ statusCode: 500, code: 'internal' }, { status: 500 });
      }),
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
    // Removed at once, while the DELETE is held …
    await waitFor(() => {
      expect(result.current.ids.has(SAVED)).toBe(false);
    });
    fail();
    // … and back once it fails.
    await waitFor(() => {
      expect(result.current.toggle.isError).toBe(true);
    });
    expect(result.current.ids.has(SAVED)).toBe(true);
  });
});

describe('a save that fails after the session ended', () => {
  it.each([
    ['before anyone signs in', false],
    ['after somebody else signed in', true],
  ])('does not bring the list back %s', async (_name, nextUserSignsIn) => {
    startTestSession();
    const held = holdAnswer(() => new HttpResponse(null, { status: 500 }));
    server.use(http.put(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, held.handler));
    const { wrapper, queryClient } = wrapperWith();
    queryClient.setQueryData(getSavedMessageListInChannelQueryKey(CHANNEL), {
      messageIds: [SAVED],
    });
    const { result } = renderHook(() => useToggleSavedMessage(), { wrapper });

    const save = result.current.mutateAsync({ channelId: CHANNEL, messageId: OTHER, saved: true });
    await held.asked;
    await leaveFromAnotherTab({ queryClient, nextUserSignsIn });
    held.answer();
    await expect(save).rejects.toThrow();

    expect(queryClient.getQueryData(getSavedMessageListInChannelQueryKey(CHANNEL))).toBeUndefined();
  });
});

it('does not send a queued request after the session ended', async () => {
  startTestSession();
  const held = holdAnswer(() => new HttpResponse(null, { status: 204 }));
  const removed = vi.fn(() => new HttpResponse(null, { status: 204 }));
  server.use(
    http.put(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, held.handler),
    http.delete(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, removed),
  );
  const { wrapper } = wrapperWith();
  const { result } = renderHook(() => useToggleSavedMessage(), { wrapper });
  const toggle = { channelId: CHANNEL, messageId: OTHER };
  const first = result.current.mutateAsync({ ...toggle, saved: true });
  const queued = result.current.mutateAsync({ ...toggle, saved: false });
  const refused = expect(queued).rejects.toThrow();
  await held.asked;

  await leaveFromAnotherTab({ nextUserSignsIn: true });
  held.answer();
  await first;
  await refused;

  expect(removed).not.toHaveBeenCalled();
});

it('does not send a save, or mark it, when the session ends before the request', async () => {
  startTestSession();
  const sent = vi.fn(() => new HttpResponse(null, { status: 204 }));
  server.use(http.put(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, sent));
  const { wrapper, queryClient } = wrapperWith();
  const { result } = renderHook(() => useToggleSavedMessage(), { wrapper });
  const held = holdCancelQueries(queryClient);

  const save = result.current.mutateAsync({ channelId: CHANNEL, messageId: OTHER, saved: true });
  const refused = expect(save).rejects.toMatchObject({ status: 401 });
  await waitFor(() => {
    expect(held.cancel).toHaveBeenCalled();
  });
  await leaveFromAnotherTab({ queryClient, nextUserSignsIn: true });
  const theirs = { messageIds: [SAVED] };
  queryClient.setQueryData(getSavedMessageListInChannelQueryKey(CHANNEL), theirs);
  held.release();
  await refused;

  expect(sent).not.toHaveBeenCalled();
  expect(queryClient.getQueryData(getSavedMessageListInChannelQueryKey(CHANNEL))).toEqual(theirs);
});
