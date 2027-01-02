import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import type { ReactElement } from 'react';
import { io } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSocket, resetConnectionStore, resetSocket, sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from './index';

export interface ReconnectingList {
  name: string;
  url: string;
  body: object;
  ui: ReactElement;
  /** The listeners of the app that the list depends on. */
  useEvents: () => void;
  /** What the rows of the list say. */
  shown: string | RegExp;
  /** The button that opens the window with the list. */
  opener?: RegExp;
  /** A live event that changes the cached rows. */
  event?: readonly [name: string, payload: unknown];
}

type Handler = (...args: unknown[]) => void;
type Answer = 'good' | 'broken' | 'unreachable';

function emitter() {
  const listeners = new Map<string, Set<Handler>>();
  return {
    on(event: string, listener: Handler) {
      listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
    },
    off(event: string, listener: Handler) {
      listeners.get(event)?.delete(listener);
    },
    emit(event: string, ...args: unknown[]) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
    },
  };
}

function WithEvents({ useEvents, children }: { useEvents: () => void; children: ReactElement }) {
  useEvents();
  return children;
}

/**
 * Test-only: opens a list on a live connection and holds all its later reads until `answer`. The
 * test file has to mock `socket.io-client` with `io: vi.fn()`.
 */
export async function openReconnectingList(list: ReconnectingList) {
  const { url, body, ui, useEvents, shown, opener } = list;
  const transport = {
    ...emitter(),
    io: emitter(),
    connected: false,
    active: true,
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
  const held: ((answer: Answer) => void)[] = [];
  const reads = { count: 0, hold: false };
  server.use(
    http.get(`*${url}`, async () => {
      reads.count += 1;
      const answer = reads.hold
        ? await new Promise<Answer>((resolve) => held.push(resolve))
        : 'good';
      if (answer === 'unreachable') return HttpResponse.error();
      return answer === 'broken'
        ? HttpResponse.json(null, { status: 503 })
        : HttpResponse.json(body);
    }),
  );
  getSocket();
  sessionStore.setState({ accessToken: 'token' });
  const { queryClient } = renderWithApi(<WithEvents useEvents={useEvents}>{ui}</WithEvents>);
  const emit = (event: string, payload?: unknown) => {
    act(() => {
      transport.emit(event, payload);
    });
  };
  const settled = () =>
    waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
  transport.connected = true;
  emit('connect');
  await settled();
  if (opener) await userEvent.click(screen.getByRole('button', { name: opener }));
  await screen.findByText(shown);
  await settled();
  reads.hold = true;
  return {
    reads,
    emit,
    isShown: () => screen.queryByText(shown) !== null,
    reconnect: async () => {
      const before = held.length;
      transport.connected = false;
      emit('disconnect', 'transport close');
      transport.connected = true;
      emit('connect');
      await waitFor(() => {
        expect(held.length).toBeGreaterThan(before);
      });
    },
    answer: async (answer: Answer) => {
      held.at(-1)?.(answer);
      await settled();
    },
  };
}

/** Test-only: what `openReconnectingList` needs around each test. Called once in the file. */
export function resetReconnectsAround() {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      },
    );
  });
  afterEach(() => {
    sessionStore.setState({ accessToken: undefined });
    resetConnectionStore();
    resetSocket();
    vi.unstubAllGlobals();
  });
}

/** Registers the tests of a list that `keepUnconfirmedDataOut` covers (UL-1115). */
export function reconnectTests(list: ReconnectingList) {
  describe(`${list.name} after a reconnect (UL-1115)`, () => {
    it('stays on the screen while it is read again, once, and after a good answer', async () => {
      const shown = await openReconnectingList(list);
      const before = shown.reads.count;
      await shown.reconnect();
      expect(shown.isShown()).toBe(true);
      await shown.answer('good');
      expect(shown.isShown()).toBe(true);
      expect(shown.reads.count).toBe(before + 1);
    });

    it.each(['broken', 'unreachable'] as const)(
      'goes when that read fails (%s), until a later one succeeds',
      async (failure) => {
        const shown = await openReconnectingList(list);
        await shown.reconnect();
        await shown.answer(failure);
        await waitFor(() => {
          expect(shown.isShown()).toBe(false);
        });

        if (list.event) {
          shown.emit(...list.event);
          // One macrotask: React Query tells its observers in the next one.
          await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
          expect(shown.isShown()).toBe(false);
        }

        await shown.reconnect();
        expect(shown.isShown()).toBe(false);
        await shown.answer('good');
        await waitFor(() => {
          expect(shown.isShown()).toBe(true);
        });
      },
    );
  });
}
