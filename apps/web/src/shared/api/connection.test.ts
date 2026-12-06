import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CONNECTION_STATES } from '@app/contracts';
import {
  applyConnectionEvent,
  bindConnectionListeners,
  getConnectionState,
  isSessionStarting,
  nextConnectionState,
  refusalOf,
  registerCatchUp,
  resetConnectionStore,
  runCatchUp,
  syncWith,
  useConnectionStore,
  type ConnectionEvent,
  type ConnectionState,
} from './connection';
import type { AppSocket } from './socket';

type Handler = (...args: unknown[]) => void;

/** A minimal emitter with the `on`/`off` shape of a Socket.IO socket or manager. */
function fakeEmitter() {
  const handlers = new Map<string, Set<Handler>>();
  return {
    on(event: string, fn: Handler) {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(fn);
    },
    off(event: string, fn: Handler) {
      handlers.get(event)?.delete(fn);
    },
    fire(event: string, ...args: unknown[]) {
      for (const fn of [...(handlers.get(event) ?? [])]) fn(...args);
    },
    count(event: string) {
      return handlers.get(event)?.size ?? 0;
    },
    total() {
      return [...handlers.values()].reduce((sum, set) => sum + set.size, 0);
    },
  };
}

function fakeSocket() {
  const socket = fakeEmitter();
  const manager = fakeEmitter();
  return { socket, manager, asSocket: { ...socket, io: manager } as unknown as AppSocket };
}

const STATES: ConnectionState[] = [...CONNECTION_STATES];

/** A refused handshake as socket.io-client reports it: the server's `data` on the error. */
function refusal(code: string): Error {
  return Object.assign(new Error(code), { data: { code } });
}

// Events whose result does not depend on the state they arrive in.
const TABLE: [ConnectionEvent, ConnectionState][] = [
  [{ type: 'connect', sync: false }, 'connected'],
  [{ type: 'connect', sync: true }, 'syncing'],
  [{ type: 'close' }, 'offline'],
  [{ type: 'disconnect', reason: 'io client disconnect' }, 'offline'],
  [{ type: 'disconnect', reason: 'transport close' }, 'reconnecting'],
  [{ type: 'disconnect', reason: 'transport error' }, 'reconnecting'],
  [{ type: 'disconnect', reason: 'ping timeout' }, 'reconnecting'],
  [{ type: 'disconnect', reason: 'io server disconnect' }, 'reconnecting'],
  [{ type: 'connect_error' }, 'offline'],
  [{ type: 'connect_error', refused: 'service.unavailable' }, 'offline'],
  [{ type: 'reconnect_error' }, 'offline'],
  [{ type: 'reconnect_failed' }, 'offline'],
];

describe('nextConnectionState', () => {
  it.each(TABLE)('%o → %s from every state', (event, expected) => {
    for (const from of STATES) expect(nextConnectionState(from, event)).toBe(expected);
  });

  it('open starts connecting only from offline', () => {
    expect(nextConnectionState('offline', { type: 'open' })).toBe('connecting');
    for (const from of ['connecting', 'connected', 'syncing', 'reconnecting'] as const) {
      expect(nextConnectionState(from, { type: 'open' })).toBe(from);
    }
  });

  it('reconnect_attempt shows reconnecting, but offline stays offline until a connect', () => {
    for (const from of ['connecting', 'connected', 'syncing', 'reconnecting'] as const) {
      expect(nextConnectionState(from, { type: 'reconnect_attempt', attempt: 1 })).toBe(
        'reconnecting',
      );
    }
    expect(nextConnectionState('offline', { type: 'reconnect_attempt', attempt: 2 })).toBe(
      'offline',
    );
  });

  it('a refused access token changes nothing: the transport refreshes it and tries again', () => {
    for (const from of STATES) {
      expect(
        nextConnectionState(from, { type: 'connect_error', refused: 'auth.unauthorized' }),
      ).toBe(from);
    }
  });

  it('sync_start enters syncing only from connected', () => {
    expect(nextConnectionState('connected', { type: 'sync_start' })).toBe('syncing');
    for (const from of ['connecting', 'syncing', 'reconnecting', 'offline'] as const) {
      expect(nextConnectionState(from, { type: 'sync_start' })).toBe(from);
    }
  });

  it('sync_done leaves syncing only, so a late one after a disconnect does not say connected', () => {
    expect(nextConnectionState('syncing', { type: 'sync_done' })).toBe('connected');
    for (const from of ['connecting', 'connected', 'reconnecting', 'offline'] as const) {
      expect(nextConnectionState(from, { type: 'sync_done' })).toBe(from);
    }
  });
});

describe('connection store + lifecycle listeners', () => {
  let unbind: (() => void) | undefined;

  beforeEach(() => {
    unbind?.();
    unbind = undefined;
    resetConnectionStore();
  });

  /** Binds the listeners and returns a recorder of the state after each step. */
  function bound() {
    const fake = fakeSocket();
    unbind = bindConnectionListeners(fake.asSocket);
    const seen: ConnectionState[] = [];
    const step = (run: () => void) => {
      run();
      seen.push(getConnectionState());
    };
    return { ...fake, seen, step };
  }

  it('starts offline: nobody is signed in yet', () => {
    expect(getConnectionState()).toBe('offline');
  });

  it('walks connecting → connected → reconnecting → offline, and back to connected (UL-184)', () => {
    const { socket, manager, seen, step } = bound();

    step(() => {
      applyConnectionEvent({ type: 'open' });
    });
    step(() => {
      socket.fire('connect');
    });
    // The network goes away.
    step(() => {
      socket.fire('disconnect', 'transport close');
    });
    step(() => {
      manager.fire('reconnect_attempt', 1);
    });
    // The first try fails: socket.io reports it on the socket and on the manager.
    step(() => {
      socket.fire('connect_error', new Error('xhr poll error'));
      manager.fire('reconnect_error', new Error('xhr poll error'));
    });
    // Later tries do not flip the indicator back and forth.
    step(() => {
      manager.fire('reconnect_attempt', 2);
    });
    step(() => {
      socket.fire('connect_error', new Error('xhr poll error'));
      manager.fire('reconnect_error', new Error('xhr poll error'));
    });
    step(() => {
      manager.fire('reconnect_attempt', 3);
    });
    step(() => {
      socket.fire('connect');
    });

    expect(seen).toEqual([
      'connecting',
      'connected',
      'reconnecting',
      'reconnecting',
      'offline',
      'offline',
      'offline',
      'offline',
      'connected',
    ]);
  });

  it('a short drop never shows offline: connected → reconnecting → connected', () => {
    const { socket, manager, seen, step } = bound();
    socket.fire('connect');

    step(() => {
      socket.fire('disconnect', 'ping timeout');
    });
    step(() => {
      manager.fire('reconnect_attempt', 1);
    });
    // The manager's reconnect (transport open) comes before the socket's connect (handshake
    // accepted), possibly much later if the server is slow: it is not "connected" yet.
    step(() => {
      manager.fire('reconnect', 1);
    });
    step(() => {
      socket.fire('connect');
    });

    expect(seen).toEqual(['reconnecting', 'reconnecting', 'reconnecting', 'connected']);
  });

  it('a first connection that fails goes connecting → offline', () => {
    const { socket, manager, seen, step } = bound();

    step(() => {
      applyConnectionEvent({ type: 'open' });
    });
    step(() => {
      socket.fire('connect_error', new Error('websocket error'));
    });
    step(() => {
      manager.fire('reconnect_attempt', 1);
    });

    expect(seen).toEqual(['connecting', 'offline', 'offline']);
  });

  it('reads why the server refused the handshake from the error data', () => {
    const { socket, seen, step } = bound();
    applyConnectionEvent({ type: 'open' });

    // An expired token: the transport refreshes it, so the indicator does not blink offline.
    step(() => {
      socket.fire('connect_error', refusal('auth.unauthorized'));
    });
    step(() => {
      socket.fire('connect_error', refusal('service.unavailable'));
    });

    expect(seen).toEqual(['connecting', 'offline']);
    expect(refusalOf(refusal('auth.unauthorized'))).toBe('auth.unauthorized');
    // Not a refusal: a failed attempt, or data this client does not know.
    for (const error of [new Error('xhr poll error'), refusal('channel.not_found'), null]) {
      expect(refusalOf(error)).toBeUndefined();
    }
  });

  it('a socket the server dropped reads reconnecting: the transport connects it again', () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    socket.fire('connect');
    socket.fire('disconnect', 'io server disconnect');
    expect(getConnectionState()).toBe('reconnecting');
  });

  it('sign-out is offline at once, also before the socket ever connected', () => {
    const { socket, seen, step } = bound();
    applyConnectionEvent({ type: 'open' });
    step(() => {
      applyConnectionEvent({ type: 'close' });
    });
    applyConnectionEvent({ type: 'open' });
    socket.fire('connect');
    step(() => {
      socket.fire('disconnect', 'io client disconnect');
    });

    expect(seen).toEqual(['offline', 'offline']);
  });

  it('listens for reconnect_* on the manager, not on the socket', () => {
    const { socket, manager, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    for (const event of ['reconnect_attempt', 'reconnect_error', 'reconnect_failed']) {
      expect(manager.count(event)).toBe(1);
      expect(socket.count(event)).toBe(0);
    }
    for (const event of ['connect', 'disconnect', 'connect_error']) {
      expect(socket.count(event)).toBe(1);
    }
    socket.fire('connect');
    socket.fire('reconnect_attempt', 1);
    expect(getConnectionState()).toBe('connected');
  });

  it('unbind removes every listener', () => {
    const { socket, manager, asSocket } = fakeSocket();
    bindConnectionListeners(asSocket)();
    expect(socket.total() + manager.total()).toBe(0);
    socket.fire('connect');
    expect(getConnectionState()).toBe('offline');
  });

  it('the hook re-renders readers on each transition', () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    const { result } = renderHook(() => useConnectionStore((s) => s.state));
    expect(result.current).toBe('offline');
    act(() => {
      socket.fire('connect');
    });
    expect(result.current).toBe('connected');
    act(() => {
      socket.fire('disconnect', 'transport close');
    });
    expect(result.current).toBe('reconnecting');
  });

  it('exposes no way to write the store from a reader', () => {
    const { result } = renderHook(() => useConnectionStore((s) => s));
    expect(Object.keys(result.current)).toEqual(['state', 'sessionStarting']);
  });
});

/** A promise and its resolve/reject, to hold a catch-up open. */
function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('catch-up and syncing (UL-130)', () => {
  let unbind: (() => void) | undefined;

  beforeEach(() => {
    unbind?.();
    unbind = undefined;
    resetConnectionStore();
  });

  it('connect with a registered catch-up shows syncing until it settles, then connected', async () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    const held = deferred();
    const task = vi.fn(() => held.promise);
    registerCatchUp(task);

    socket.fire('connect');
    expect(getConnectionState()).toBe('syncing');
    expect(task).toHaveBeenCalledTimes(1);

    held.resolve();
    await vi.waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
  });

  it('every reconnect runs the catch-up again and shows syncing again', async () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    const task = vi.fn(() => Promise.resolve());
    registerCatchUp(task);

    socket.fire('connect');
    await vi.waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
    socket.fire('disconnect', 'transport close');
    socket.fire('connect');
    expect(getConnectionState()).toBe('syncing');
    await vi.waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('a failed catch-up still ends syncing (the feed shows its own error)', async () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    registerCatchUp(() => Promise.reject(new Error('offline')));

    socket.fire('connect');
    await vi.waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
    warn.mockRestore();
  });

  it('a disconnect during the catch-up shows reconnecting, and its late end does not say connected', async () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    const held = deferred();
    registerCatchUp(() => held.promise);

    socket.fire('connect');
    socket.fire('disconnect', 'transport close');
    expect(getConnectionState()).toBe('reconnecting');
    held.resolve();
    await held.promise;
    await Promise.resolve();
    expect(getConnectionState()).toBe('reconnecting');
  });

  it('an older catch-up ending late does not cut the current one short', async () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    const first = deferred();
    const second = deferred();
    const task = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    registerCatchUp(task);

    socket.fire('connect');
    socket.fire('disconnect', 'transport close');
    socket.fire('connect');
    first.resolve();
    await first.promise;
    await Promise.resolve();
    expect(getConnectionState()).toBe('syncing');

    second.resolve();
    await vi.waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
  });

  it('connect with nothing registered goes straight to connected', () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    const off = registerCatchUp(() => Promise.resolve());
    off();

    socket.fire('connect');
    expect(getConnectionState()).toBe('connected');
  });

  it('syncWith on a live connection shows syncing while the task runs', async () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    socket.fire('connect');
    const held = deferred();

    const done = syncWith(() => held.promise);
    expect(getConnectionState()).toBe('syncing');
    held.resolve();
    await done;
    expect(getConnectionState()).toBe('connected');
  });

  it('syncWith without a connection keeps the state', async () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    for (const state of ['offline', 'reconnecting'] as const) {
      if (state === 'reconnecting') socket.fire('disconnect', 'transport close');

      const done = syncWith(() => Promise.resolve());
      expect(getConnectionState()).toBe(state);
      await done;
      expect(getConnectionState()).toBe(state);
    }
  });
  it('runCatchUp on a live connection keeps it connected while the task runs', async () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    socket.fire('connect');
    const held = deferred();

    const done = runCatchUp(() => held.promise);
    expect(getConnectionState()).toBe('connected');
    held.resolve();
    await done;
    expect(getConnectionState()).toBe('connected');
  });

  it('a running runCatchUp keeps a reconnect in syncing until it settles too', async () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    socket.fire('connect');
    const quiet = deferred();
    const quietDone = runCatchUp(() => quiet.promise);

    socket.fire('disconnect', 'transport close');
    const off = registerCatchUp(() => Promise.resolve());
    socket.fire('connect');
    expect(getConnectionState()).toBe('syncing');
    await Promise.resolve();
    await Promise.resolve();
    expect(getConnectionState()).toBe('syncing');

    quiet.resolve();
    await quietDone;
    expect(getConnectionState()).toBe('connected');
    off();
  });
  it('marks the syncing of the first connect as the session start, not that of a reconnect', async () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    const off = registerCatchUp(() => Promise.resolve());
    expect(isSessionStarting()).toBe(false);

    applyConnectionEvent({ type: 'open' });
    expect(isSessionStarting()).toBe(true);
    socket.fire('connect');
    expect(getConnectionState()).toBe('syncing');
    expect(isSessionStarting()).toBe(true);
    await vi.waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
    expect(isSessionStarting()).toBe(false);

    socket.fire('disconnect', 'transport close');
    socket.fire('connect');
    expect(getConnectionState()).toBe('syncing');
    expect(isSessionStarting()).toBe(false);
    await vi.waitFor(() => {
      expect(getConnectionState()).toBe('connected');
    });
    off();
  });

  it('ends the session start when the first connect is lost before it synced', () => {
    const { socket, asSocket } = fakeSocket();
    unbind = bindConnectionListeners(asSocket);
    const off = registerCatchUp(() => new Promise(() => undefined));
    applyConnectionEvent({ type: 'open' });
    socket.fire('connect');
    socket.fire('disconnect', 'transport close');
    socket.fire('connect');

    expect(getConnectionState()).toBe('syncing');
    expect(isSessionStarting()).toBe(false);
    off();
  });
});
