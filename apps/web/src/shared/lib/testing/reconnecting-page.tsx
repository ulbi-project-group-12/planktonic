import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import type { ReactElement } from 'react';
import { io } from 'socket.io-client';
import { expect, vi } from 'vitest';
import { getSocket, sessionStore } from '@/shared/api';
import { server } from '@/shared/api-mocks-node';
import { renderWithApi } from './index';

/** What the api does with the reads of one part of a page. */
export type ReadMode = 'good' | 'broken' | 'unreachable' | 'refused' | 'held';

interface PagePart {
  url: string;
  body: () => object;
}

type Handler = (...args: unknown[]) => void;

/** Test-only: waits in real time, with React told of what comes meanwhile. */
export const wait = (ms: number) =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** Not `toBeVisible`: that one does not know that `visible` shows a part of what is hidden. */
export function isInView(element: Element): boolean {
  return getComputedStyle(element).visibility !== 'hidden';
}

/** Test-only: whether the text is in view somewhere, as text or in a field. */
export const sees = (text: string) =>
  [
    ...screen.queryAllByText(text, { exact: false }),
    ...screen.queryAllByDisplayValue(text, { exact: false }),
  ].some(isInView);

/** jsdom loads no Tailwind, and what is hidden is the whole point here. Returns the way back. */
export function addVisibilityStyles(): () => void {
  const style = document.createElement('style');
  style.textContent = '.invisible { visibility: hidden } .visible { visibility: visible }';
  document.head.append(style);
  return () => {
    style.remove();
  };
}

function fakeTransport() {
  const listeners = new Map<string, Set<Handler>>();
  return {
    on: (event: string, listener: Handler) => {
      listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
    },
    off: (event: string, listener: Handler) => {
      listeners.get(event)?.delete(listener);
    },
    io: { on: vi.fn(), off: vi.fn() },
    connected: false,
    active: true,
    connect: vi.fn(),
    disconnect: vi.fn(),
    emit: vi.fn(),
    hear: (event: string, payload?: unknown) => {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(payload);
    },
  };
}

/**
 * Test-only: opens a page on a live connection, with a switch for the answers of each read it is
 * made of (UL-1127). The test file has to mock `socket.io-client` with `io: vi.fn()` and to call
 * `resetReconnectsAround`.
 */
export async function openReconnectingPage<Part extends string>({
  ui,
  useEvents,
  parts,
  ready,
}: {
  ui: ReactElement;
  useEvents: () => void;
  parts: Record<Part, PagePart>;
  /** A text that the page shows once it is loaded. */
  ready: string;
}) {
  const names = Object.keys(parts) as Part[];
  const all = <T,>(value: T) =>
    Object.fromEntries(names.map((name) => [name, value])) as Record<Part, T>;
  const transport = fakeTransport();
  vi.mocked(io).mockImplementation((() => transport) as unknown as typeof io);
  const api = {
    modes: all<ReadMode>('good'),
    /** How many reads have been asked for, and how many nobody has given up or answered. */
    reads: all(0),
    running: all(0),
    /** Whether a read asked after the last reconnect has succeeded. */
    confirmed: all(true),
  };
  let connects = 0;
  const held: (() => void)[] = [];
  server.use(
    ...names.map((name) =>
      http.get(`*${parts[name].url}`, async ({ request: { signal } }) => {
        api.reads[name] += 1;
        api.running[name] += 1;
        const askedAt = connects;
        const answered = new AbortController();
        const end = () => {
          api.running[name] -= 1;
          answered.abort();
        };
        signal.addEventListener('abort', end, { signal: answered.signal });
        if (api.modes[name] === 'held') await new Promise<void>((resolve) => held.push(resolve));
        const mode = api.modes[name];
        const isGivenUp = signal.aborted;
        if (!isGivenUp) end();
        if (mode === 'broken') return HttpResponse.json(null, { status: 503 });
        if (mode === 'unreachable') return HttpResponse.error();
        if (mode === 'refused') {
          return HttpResponse.json({ code: 'project.not_found', message: 'no' }, { status: 404 });
        }
        if (askedAt === connects && !isGivenUp) api.confirmed[name] = true;
        return HttpResponse.json(parts[name].body());
      }),
    ),
  );
  function Page() {
    useEvents();
    return ui;
  }
  getSocket();
  sessionStore.setState({ accessToken: 'token' });
  const { queryClient } = renderWithApi(<Page />);
  // The next macrotask too: a read that was given up is asked for again there.
  const settled = async () => {
    await wait(5);
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    await wait(5);
  };
  const connect = () => {
    connects += 1;
    api.confirmed = all(false);
    act(() => {
      transport.connected = true;
      transport.hear('connect');
    });
  };
  const reconnect = () => {
    act(() => {
      transport.connected = false;
      transport.hear('disconnect', 'transport close');
    });
    connect();
  };
  connect();
  await screen.findAllByText(ready, {}, { timeout: 4000 });
  await settled();
  const user = userEvent.setup();
  const notices = () => screen.queryAllByTestId('unconfirmed-notice');
  const pressRetry = async () => {
    const [first] = notices();
    if (!first) throw new Error('No notice with Retry is shown');
    await user.click(within(first).getByRole('button', { name: 'Retry' }));
  };
  return {
    api,
    queryClient,
    user,
    settled,
    reconnect,
    notices,
    pressRetry,
    setAll: (mode: ReadMode) => {
      api.modes = all(mode);
    },
    release: () => {
      for (const go of held.splice(0)) go();
    },
    hear: (event: string, payload: unknown) => {
      act(() => {
        transport.hear(event, payload);
      });
    },
    /** A reconnect after which the api has no answer. */
    lose: async (mode: ReadMode = 'broken') => {
      api.modes = all(mode);
      reconnect();
      await settled();
    },
    /** The api answers again: by Retry, or by another reconnect. */
    bringBack: async (by: 'retry' | 'reconnect' = 'retry') => {
      api.modes = all('good');
      if (by === 'retry') await pressRetry();
      else reconnect();
      await settled();
    },
  };
}

/** Test-only, mulberry32: the same order of steps for the same seed. */
export function seededRandom(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
