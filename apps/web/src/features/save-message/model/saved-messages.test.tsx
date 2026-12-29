import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { createQueryClient, getSavedMessageListInChannelQueryKey } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { useSavedMessageIds, useToggleSavedMessage } from './saved-messages';
import {
  goOffline,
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

describe('several toggles without a network (UL-843)', () => {
  const setup = () => {
    const { wrapper, queryClient } = wrapperWith();
    const key = getSavedMessageListInChannelQueryKey(CHANNEL);
    queryClient.setQueryData(key, { messageIds: [SAVED] });
    const { result } = renderHook(() => useToggleSavedMessage(), { wrapper });
    const toggle = (messageId: string, saved: boolean) =>
      result.current.mutateAsync({ channelId: CHANNEL, messageId, saved });
    const marks = () =>
      queryClient.getQueryData<{ messageIds: string[] }>(key)?.messageIds.toSorted();
    const read = (messageIds: string[]) => {
      queryClient.setQueryData(key, { messageIds });
    };
    return { toggle, marks, read, queryClient };
  };

  it.each([
    [
      'saved and removed again',
      [
        [OTHER, true],
        [OTHER, false],
      ],
    ],
    [
      'removed and saved again',
      [
        [SAVED, false],
        [SAVED, true],
      ],
    ],
    [
      'saved and another one removed',
      [
        [OTHER, true],
        [SAVED, false],
      ],
    ],
  ] as const)('puts every mark back: a message %s', async (_name, toggles) => {
    const { toggle, marks } = setup();
    goOffline(server);
    const results = await Promise.allSettled(toggles.map(([id, saved]) => toggle(id, saved)));

    expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
    expect(marks()).toEqual([SAVED]);
  });

  it('goes back to the save that has reached the server', async () => {
    const { toggle, marks } = setup();
    server.use(
      http.put(
        `*/api/channels/${CHANNEL}/messages/${OTHER}/saved`,
        () => new HttpResponse(null, { status: 204 }),
      ),
      http.delete(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, () => HttpResponse.error()),
    );
    await Promise.allSettled([toggle(OTHER, true), toggle(OTHER, false)]);
    expect(marks()).toEqual([SAVED, OTHER]);
  });

  it('keeps the mark of a later toggle that is still on its way', async () => {
    const { toggle, marks } = setup();
    const held = holdAnswer(() => new HttpResponse(null, { status: 204 }));
    server.use(
      http.put(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, () => HttpResponse.error()),
      http.delete(`*/api/channels/${CHANNEL}/messages/${SAVED}/saved`, held.handler),
    );
    const failed = toggle(OTHER, true);
    const removed = toggle(SAVED, false);
    await expect(failed).rejects.toThrow();
    expect(marks()).toEqual([]);
    held.answer();
    await removed;
  });

  it('keeps the last of three toggles of one message while it is on its way', async () => {
    const { toggle, marks } = setup();
    const held = holdAnswer(() => new HttpResponse(null, { status: 204 }));
    server.use(
      http.put(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, () => HttpResponse.error(), {
        once: true,
      }),
      http.put(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, held.handler),
      http.delete(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, () => HttpResponse.error()),
    );
    const failed = Promise.allSettled([toggle(OTHER, true), toggle(OTHER, false)]);
    const last = toggle(OTHER, true);
    await failed;
    expect(marks()).toEqual([SAVED, OTHER]);
    held.answer();
    await last;
  });

  it('goes back to what a read between two toggles has shown', async () => {
    let saved = [SAVED];
    const list = vi.fn((): Response => HttpResponse.json({ messageIds: saved }));
    const put = holdAnswer(() => HttpResponse.error());
    const removal = holdAnswer(() => HttpResponse.error());
    server.use(
      http.get(`*/api/channels/${CHANNEL}/saved-messages`, list),
      http.put(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, put.handler),
      http.delete(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, removal.handler),
    );
    const { wrapper, queryClient } = wrapperWith();
    const key = getSavedMessageListInChannelQueryKey(CHANNEL);
    const { result } = renderHook(
      () => ({ ids: useSavedMessageIds(CHANNEL), toggle: useToggleSavedMessage() }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.ids.has(SAVED)).toBe(true);
    });
    const toggle = (isSaved: boolean) =>
      result.current.toggle.mutateAsync({ channelId: CHANNEL, messageId: OTHER, saved: isSaved });
    const first = expect(toggle(true)).rejects.toThrow();
    await put.asked;
    // Another tab has saved it, and this one gets the focus.
    saved = [OTHER, SAVED];
    await act(() => queryClient.refetchQueries({ queryKey: key }));

    const second = expect(toggle(false)).rejects.toThrow();
    await waitFor(() => {
      expect(result.current.ids.has(OTHER)).toBe(false);
    });
    list.mockImplementation(() => HttpResponse.error());
    put.answer();
    await first;
    await removal.asked;
    removal.answer();
    await second;
    await waitFor(() => {
      expect(result.current.ids.has(OTHER)).toBe(true);
    });
  });

  it('makes up no list when it has left the cache before the failure', async () => {
    const { toggle, queryClient } = setup();
    const held = holdAnswer(() => HttpResponse.error());
    server.use(http.put(`*/api/channels/${CHANNEL}/messages/${OTHER}/saved`, held.handler));
    const failed = expect(toggle(OTHER, true)).rejects.toThrow();
    await held.asked;
    queryClient.removeQueries();
    held.answer();
    await failed;
    expect(queryClient.getQueryData(getSavedMessageListInChannelQueryKey(CHANNEL))).toBeUndefined();
  });

  it('goes back to what a later read has shown, not to the mark before an older failure', async () => {
    const { toggle, marks, read } = setup();
    goOffline(server);
    await expect(toggle(OTHER, true)).rejects.toThrow();
    // Saved in another tab meanwhile.
    read([SAVED, OTHER]);
    await expect(toggle(OTHER, false)).rejects.toThrow();
    expect(marks()).toEqual([SAVED, OTHER]);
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
