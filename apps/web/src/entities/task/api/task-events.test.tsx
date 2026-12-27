import { type InfiniteData, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { delay, HttpResponse, http } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import type { ListTaskEventsResponse } from '@app/contracts';
import { createQueryClient } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { useTaskEvents } from './task-events';

const page = (id: string, nextCursor: string | null): ListTaskEventsResponse => ({
  events: [
    {
      id,
      kind: 'STATUS',
      actorType: 'GITHUB',
      actor: null,
      deliveryId: null,
      before: 'To do',
      after: 'Review',
      createdAt: '2026-12-03T09:00:00.000Z',
      pullRequest: { number: 12, title: 'T', url: 'https://github.com/acme/web/pull/12' },
    },
  ],
  nextCursor,
});

/** A loaded history of two pages at most, and a switch that makes the server fail. */
async function loaded() {
  const state = { fails: false, hangs: false, asked: 0 };
  server.use(
    http.get('/api/workspaces/acme/projects/WEB/tasks/WEB-1/events', async ({ request }) => {
      state.asked += 1;
      if (state.hangs) await delay('infinite');
      // 409: an error the client does not repeat.
      if (state.fails) return HttpResponse.json({}, { status: 409 });
      const older = new URL(request.url).searchParams.has('beforeId');
      return HttpResponse.json(older ? page('1', null) : page('9', '9'));
    }),
  );
  const client = createQueryClient({ retry: false });
  const { result } = renderHook(() => useTaskEvents('acme', 'WEB', 'WEB-1'), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await waitFor(() => {
    expect(result.current.data).toBeDefined();
  });
  const numbers = () =>
    result.current.data?.pages.flatMap((p) => p.events.map((e) => e.pullRequest?.number ?? null));
  return { client, state, result, numbers };
}

describe('useTaskEvents: the pull requests after a failed read (UL-329)', () => {
  it('keeps the rows without them, and a read that succeeds brings them back', async () => {
    const { state, result, numbers } = await loaded();
    expect(numbers()).toEqual([12]);

    state.fails = true;
    await result.current.refetch();
    await waitFor(() => {
      expect(numbers()).toEqual([null]);
    });

    state.fails = false;
    await result.current.refetch();
    await waitFor(() => {
      expect(numbers()).toEqual([12]);
    });
  });

  it('does not bring them back with an older page read after the failure', async () => {
    const { state, result, numbers } = await loaded();
    state.fails = true;
    await result.current.refetch();
    state.fails = false;
    await result.current.fetchNextPage();
    await waitFor(() => {
      expect(numbers()).toEqual([null, 12]);
    });
  });

  it('leaves them when a read is only cancelled', async () => {
    const { client, state, result, numbers } = await loaded();
    state.hangs = true;
    void result.current.refetch();
    await waitFor(() => {
      expect(state.asked).toBe(2);
    });
    await client.cancelQueries();
    // The aborted request fails a moment after the cancel.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(numbers()).toEqual([12]);
  });
});

/** The same history on a client that repeats a failed read, as in the app, only without the wait. */
async function loadedWithRetries() {
  const state = { failures: 0, status: 503, asked: 0 };
  server.use(
    http.get('/api/workspaces/acme/projects/WEB/tasks/WEB-1/events', ({ request }) => {
      state.asked += 1;
      if (state.failures > 0) {
        state.failures -= 1;
        return HttpResponse.json({}, { status: state.status });
      }
      const older = new URL(request.url).searchParams.has('beforeId');
      return HttpResponse.json(older ? page('1', null) : page('9', '9'));
    }),
  );
  const client = createQueryClient();
  const { queries } = client.getDefaultOptions();
  client.setDefaultOptions({ queries: { ...queries, retryDelay: 0 } });
  const { result } = renderHook(() => useTaskEvents('acme', 'WEB', 'WEB-1'), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await waitFor(() => {
    expect(result.current.data).toBeDefined();
  });
  /** Every number the rows have lacked since now, also between two attempts. */
  const taken: boolean[] = [];
  client.getQueryCache().subscribe(({ query }) => {
    const data = query.state.data as InfiniteData<ListTaskEventsResponse> | undefined;
    taken.push(data?.pages.some((p) => p.events.some((e) => !e.pullRequest)) ?? false);
  });
  state.asked = 0;
  const numbers = () =>
    result.current.data?.pages.flatMap((p) => p.events.map((e) => e.pullRequest?.number ?? null));
  return { state, result, numbers, taken };
}

describe('useTaskEvents: a failed read that the client repeats (UL-329)', () => {
  it.each(['refetch', 'fetchNextPage'] as const)(
    'keeps the pull requests when the repeat of a %s succeeds',
    async (read) => {
      const { state, result, numbers, taken } = await loadedWithRetries();
      state.failures = 1;
      await result.current[read]();
      expect(state.asked).toBe(2);
      expect(taken).not.toContain(true);
      expect(numbers()).not.toContain(null);
    },
  );

  it('keeps them when only the last repeat succeeds', async () => {
    const { state, result, numbers, taken } = await loadedWithRetries();
    state.failures = 2;
    await result.current.refetch();
    expect(state.asked).toBe(3);
    expect(taken).not.toContain(true);
    expect(numbers()).not.toContain(null);
  });

  it('takes them out after the last attempt', async () => {
    const { state, result, numbers } = await loadedWithRetries();
    state.failures = 10;
    await result.current.refetch();
    expect(state.asked).toBe(3);
    await waitFor(() => {
      expect(numbers()).toEqual([null]);
    });
  });

  it.each([403, 404])('takes them out at once on a %i, which is not repeated', async (status) => {
    const { state, result, numbers } = await loadedWithRetries();
    Object.assign(state, { failures: 10, status });
    await result.current.refetch();
    expect(state.asked).toBe(1);
    await waitFor(() => {
      expect(numbers()).toEqual([null]);
    });
  });
});
