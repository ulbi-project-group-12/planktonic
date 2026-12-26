import { io } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getConnectionState, resetConnectionStore } from './connection';
import { refreshAccessToken, sessionStore } from './session';
import { ensureSocketSession, getSocket, HANDSHAKE_TIMEOUT_MS, resetSocket } from './socket';

type Handler = (...args: unknown[]) => void;

function emitter() {
  const handlers = new Map<string, Set<Handler>>();
  return {
    on(event: string, fn: Handler) {
      handlers.set(event, (handlers.get(event) ?? new Set()).add(fn));
    },
    off(event: string, fn: Handler) {
      handlers.get(event)?.delete(fn);
    },
    fire(event: string, ...args: unknown[]) {
      for (const fn of [...(handlers.get(event) ?? [])]) fn(...args);
    },
  };
}

/** The slice of a socket.io-client socket the transport uses, with its real `active` rules. */
function fakeSocket() {
  const base = emitter();
  const fake = {
    ...base,
    io: emitter(),
    connected: false,
    active: false,
    connect: vi.fn(() => {
      fake.active = true;
    }),
    disconnect: vi.fn(() => {
      const wasConnected = fake.connected;
      fake.connected = false;
      fake.active = false;
      // socket.io-client emits `disconnect` only for a socket that was connected.
      if (wasConnected) base.fire('disconnect', 'io client disconnect');
    }),
    /** The server accepted the handshake. */
    accept() {
      fake.connected = true;
      base.fire('connect');
    },
    /** The server refused it: the socket goes inactive and socket.io does not retry. */
    refuse(code: string) {
      fake.active = false;
      base.fire('connect_error', Object.assign(new Error(code), { data: { code } }));
    },
    /** The server dropped a connected socket: not retried by socket.io either. */
    kick() {
      fake.connected = false;
      fake.active = false;
      base.fire('disconnect', 'io server disconnect');
    },
    /** The network went away: socket.io keeps the socket active and retries by itself. */
    drop() {
      fake.connected = false;
      base.fire('disconnect', 'transport close');
    },
  };
  return fake;
}

const sockets = vi.hoisted((): { last: unknown } => ({ last: undefined }));

vi.mock('socket.io-client', () => ({ io: vi.fn() }));
vi.mock('./session', async (original) => ({
  ...(await original<typeof import('./session')>()),
  refreshAccessToken: vi.fn(),
}));

const refresh = vi.mocked(refreshAccessToken);
const current = () => sockets.last as ReturnType<typeof fakeSocket>;

/** What the client would put into the handshake right now (socket.io calls `auth` per connect). */
function handshake(): unknown {
  const options = vi.mocked(io).mock.calls[0]![0] as unknown as {
    auth: (send: (data: object) => void) => void;
  };
  let sent: unknown;
  options.auth((data) => {
    sent = data;
  });
  return sent;
}

/** A token shaped like the api's: only the `sid` claim matters to the client. */
function token(sid: string, n = 0): string {
  const claims = btoa(JSON.stringify({ sub: 'user', sid, n }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `header.${claims}.signature`;
}

function signIn(accessToken: string): void {
  sessionStore.setState({ accessToken, restoreStatus: 'done' });
}

function signOut(): void {
  sessionStore.setState({ accessToken: undefined, restoreStatus: 'done' });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(io).mockReset();
  vi.mocked(io).mockImplementation((() => {
    sockets.last = fakeSocket();
    return sockets.last;
  }) as unknown as typeof io);
  refresh.mockReset();
  resetSocket();
  resetConnectionStore();
  sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle' });
});

afterEach(() => {
  resetSocket();
  vi.useRealTimers();
});

describe('getSocket', () => {
  it('creates one client per tab on the page origin, not connected yet', () => {
    const first = getSocket();
    const second = getSocket();

    expect(second).toBe(first);
    expect(io).toHaveBeenCalledTimes(1);
    expect(io).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/socket.io', autoConnect: false }),
    );
    expect(current().connect).not.toHaveBeenCalled();
  });

  it('gives the access token as a function, so each handshake sends the current one', () => {
    getSocket();
    const { auth } = vi.mocked(io).mock.calls[0]![0] as unknown as { auth: unknown };
    expect(auth).toBeTypeOf('function');

    signIn('first');
    expect(handshake()).toEqual({ token: 'first' });
    // The token was refreshed; the socket object is the same, the next handshake is not.
    signIn('second');
    expect(handshake()).toEqual({ token: 'second' });
    signOut();
    expect(handshake()).toEqual({});
  });
});

describe('ensureSocketSession: the session owns the connection', () => {
  it('does not create or connect a socket while nobody is signed in', () => {
    ensureSocketSession();

    expect(io).not.toHaveBeenCalled();
    expect(getConnectionState()).toBe('offline');
  });

  it('connects once after sign-in and shows connecting, then connected', () => {
    ensureSocketSession();
    signIn(token('s1'));

    expect(io).toHaveBeenCalledTimes(1);
    expect(current().connect).toHaveBeenCalledTimes(1);
    expect(getConnectionState()).toBe('connecting');

    current().accept();
    expect(getConnectionState()).toBe('connected');
  });

  it('connects at once when the session was restored before the binding', () => {
    signIn(token('s1'));
    ensureSocketSession();

    expect(current().connect).toHaveBeenCalledTimes(1);
  });

  it('binds once: a second call adds no second subscription', () => {
    ensureSocketSession();
    ensureSocketSession();
    signIn(token('s1'));

    expect(current().connect).toHaveBeenCalledTimes(1);
  });

  it('disconnects on sign-out and shows offline', () => {
    ensureSocketSession();
    signIn(token('s1'));
    current().accept();

    signOut();

    expect(current().disconnect).toHaveBeenCalledTimes(1);
    expect(getConnectionState()).toBe('offline');
  });

  it('a sign-out before the first connect still ends in offline', () => {
    ensureSocketSession();
    signIn(token('s1'));
    expect(getConnectionState()).toBe('connecting');

    signOut();

    expect(current().disconnect).toHaveBeenCalledTimes(1);
    expect(getConnectionState()).toBe('offline');
  });

  it('keeps the socket through a token refresh of the same session', () => {
    ensureSocketSession();
    signIn(token('s1', 1));
    current().accept();

    signIn(token('s1', 2));

    expect(current().disconnect).not.toHaveBeenCalled();
    expect(current().connect).toHaveBeenCalledTimes(1);
    expect(getConnectionState()).toBe('connected');
  });

  it('reconnects as the new user when the session changes without a sign-out', () => {
    ensureSocketSession();
    signIn(token('s1'));
    current().accept();

    signIn(token('s2'));

    // The old socket was in the previous user's rooms.
    expect(current().disconnect).toHaveBeenCalledTimes(1);
    expect(current().connect).toHaveBeenCalledTimes(2);
    expect(getConnectionState()).toBe('connecting');
    expect(handshake()).toEqual({ token: token('s2') });
  });

  it('treats tokens it cannot read as different sessions', () => {
    ensureSocketSession();
    signIn('opaque-1');
    current().accept();

    signIn('opaque-2');

    expect(current().disconnect).toHaveBeenCalledTimes(1);
    expect(current().connect).toHaveBeenCalledTimes(2);
  });

  it('connects again after signing out and in', () => {
    ensureSocketSession();
    signIn(token('s1'));
    current().accept();
    signOut();
    signIn(token('s2'));

    expect(io).toHaveBeenCalledTimes(1);
    expect(current().connect).toHaveBeenCalledTimes(2);
    expect(getConnectionState()).toBe('connecting');
  });
});

describe('recovery: what socket.io does not retry by itself', () => {
  /** Signed in and connected, with the handshake's token recorded as socket.io would. */
  function connected(accessToken = token('s1', 1)) {
    ensureSocketSession();
    signIn(accessToken);
    handshake();
    current().accept();
    return current();
  }

  it('refreshes the token after auth.unauthorized and connects again at once', async () => {
    const socket = connected();
    socket.drop();
    expect(getConnectionState()).toBe('reconnecting');
    refresh.mockImplementation(() => {
      signIn(token('s1', 2));
      return Promise.resolve('refreshed');
    });

    handshake();
    socket.refuse('auth.unauthorized');
    await vi.advanceTimersByTimeAsync(0);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(2);
    // The indicator never said offline on the way.
    expect(getConnectionState()).toBe('reconnecting');
    expect(handshake()).toEqual({ token: token('s1', 2) });
    socket.accept();
    expect(getConnectionState()).toBe('connected');
  });

  it('skips the refresh when a REST call already brought a newer token', async () => {
    const socket = connected();
    socket.drop();
    handshake();
    // The token changed between the handshake and its refusal.
    signIn(token('s1', 2));

    socket.refuse('auth.unauthorized');
    await vi.advanceTimersByTimeAsync(0);

    expect(refresh).not.toHaveBeenCalled();
    expect(socket.connect).toHaveBeenCalledTimes(2);
  });

  it('ends the session when the refresh is rejected: the socket closes, the gate takes over', async () => {
    const socket = connected();
    socket.drop();
    refresh.mockResolvedValue('rejected');

    handshake();
    socket.refuse('auth.unauthorized');
    await vi.advanceTimersByTimeAsync(0);

    expect(sessionStore.getState().accessToken).toBeUndefined();
    expect(getConnectionState()).toBe('offline');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });

  it('a rejected refresh of an older token does not end a newer session', async () => {
    const socket = connected();
    socket.drop();
    const newer = token('s2');
    refresh.mockImplementation(() => {
      signIn(newer);
      return Promise.resolve('rejected');
    });

    handshake();
    socket.refuse('auth.unauthorized');
    await vi.advanceTimersByTimeAsync(0);

    expect(sessionStore.getState().accessToken).toBe(newer);
  });

  it('shows offline and keeps trying when the refresh cannot be asked', async () => {
    const socket = connected();
    socket.drop();
    refresh.mockResolvedValue('unavailable');

    handshake();
    socket.refuse('auth.unauthorized');
    await vi.advanceTimersByTimeAsync(0);

    expect(getConnectionState()).toBe('offline');
    expect(sessionStore.getState().accessToken).toBe(token('s1', 1));
    expect(socket.connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.connect).toHaveBeenCalledTimes(2);
  });

  it('connects at once when the refresh gets through after an outage', async () => {
    const socket = connected();
    socket.drop();
    refresh.mockResolvedValue('unavailable');
    for (let round = 0; round < 6; round += 1) {
      handshake();
      socket.refuse('auth.unauthorized');
      await vi.advanceTimersByTimeAsync(round < 5 ? 30_000 : 0);
    }
    const calls = socket.connect.mock.calls.length;

    // The session's own retry brought the token; the socket does not wait out its 30 s.
    signIn(token('s1', 2));
    await vi.advanceTimersByTimeAsync(0);

    expect(socket.connect).toHaveBeenCalledTimes(calls + 1);
    expect(handshake()).toEqual({ token: token('s1', 2) });
  });

  it('backs off when a fresh token is refused again, instead of spinning', async () => {
    const socket = connected();
    socket.drop();
    let n = 1;
    refresh.mockImplementation(() => {
      n += 1;
      signIn(token('s1', n));
      return Promise.resolve('refreshed');
    });

    handshake();
    socket.refuse('auth.unauthorized');
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.connect).toHaveBeenCalledTimes(2);

    // Refused once more, straight after a refresh: now it waits, and says offline meanwhile.
    handshake();
    socket.refuse('auth.unauthorized');
    await vi.advanceTimersByTimeAsync(0);
    expect(getConnectionState()).toBe('offline');
    expect(socket.connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(socket.connect).toHaveBeenCalledTimes(3);

    handshake();
    socket.refuse('auth.unauthorized');
    await vi.advanceTimersByTimeAsync(3_999);
    expect(socket.connect).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.connect).toHaveBeenCalledTimes(4);
  });

  it('retries service.unavailable with a growing delay, capped at 30 s, without a refresh', async () => {
    ensureSocketSession();
    signIn(token('s1'));
    const socket = current();
    const delays = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];

    for (const [index, delay] of delays.entries()) {
      socket.refuse('service.unavailable');
      expect(getConnectionState()).toBe('offline');
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(socket.connect).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(socket.connect).toHaveBeenCalledTimes(index + 2);
    }
    expect(refresh).not.toHaveBeenCalled();
  });

  it('retries a refusal it has no name for, like any other', async () => {
    ensureSocketSession();
    signIn(token('s1'));
    const socket = current();

    // A code from a newer api, and a refusal without data at all.
    socket.refuse('realtime.maintenance');
    expect(getConnectionState()).toBe('offline');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.connect).toHaveBeenCalledTimes(2);
    socket.active = false;
    socket.fire('connect_error', new Error('refused'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(socket.connect).toHaveBeenCalledTimes(3);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('a refresh that ends after the socket was reopened does not touch the new connection', async () => {
    const socket = connected();
    socket.drop();
    const pending = Promise.withResolvers<'unavailable'>();
    refresh.mockReturnValue(pending.promise);
    handshake();
    socket.refuse('auth.unauthorized');

    // Signed out and in again while the refresh is on its way: a new, connected socket session.
    signOut();
    signIn(token('s2'));
    socket.accept();
    pending.resolve('unavailable');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(getConnectionState()).toBe('connected');
    expect(socket.connect).toHaveBeenCalledTimes(2);
  });

  it('treats a refresh that throws like one that could not be asked', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const socket = connected();
    socket.drop();
    refresh.mockRejectedValue(new Error('lock manager gone'));

    handshake();
    socket.refuse('auth.unauthorized');
    await vi.advanceTimersByTimeAsync(0);
    expect(getConnectionState()).toBe('offline');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(socket.connect).toHaveBeenCalledTimes(2);
    expect(sessionStore.getState().accessToken).toBe(token('s1', 1));
    warn.mockRestore();
  });

  it('starts the delays over after a successful connect', async () => {
    const socket = connected();
    socket.kick();
    await vi.advanceTimersByTimeAsync(1_000);
    socket.kick();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(socket.connect).toHaveBeenCalledTimes(3);

    socket.accept();
    socket.kick();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.connect).toHaveBeenCalledTimes(4);
  });

  it('connects again after the server dropped the socket', async () => {
    const socket = connected();

    socket.kick();
    expect(getConnectionState()).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(socket.connect).toHaveBeenCalledTimes(2);
  });

  it('leaves a network loss to socket.io: no extra connect()', async () => {
    const socket = connected();

    socket.drop();
    socket.fire('connect_error', new Error('xhr poll error'));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('drops a pending retry on sign-out', async () => {
    const socket = connected();
    socket.kick();

    signOut();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(getConnectionState()).toBe('offline');
  });

  it('does nothing about a refusal while nobody is signed in', async () => {
    // A page that calls connect() for a guest: the server says unauthorized, and that is all.
    const socket = getSocket() as unknown as ReturnType<typeof fakeSocket>;
    socket.connect();
    handshake();

    socket.refuse('auth.unauthorized');
    await vi.advanceTimersByTimeAsync(60_000);

    expect(refresh).not.toHaveBeenCalled();
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(getConnectionState()).toBe('offline');
  });
});

describe('a handshake the server never answers (UL-184)', () => {
  it('gives the attempt up after the timeout, shows offline and retries with backoff', async () => {
    ensureSocketSession();
    signIn(token('s1'));
    const socket = current();
    // The transport opened; the server's handshake middleware hangs.
    socket.io.fire('open');
    expect(getConnectionState()).toBe('connecting');

    await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS - 1);
    expect(socket.disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(getConnectionState()).toBe('offline');

    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.connect).toHaveBeenCalledTimes(2);
    socket.io.fire('open');
    // A second hang waits longer before the next try.
    await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS + 1_999);
    expect(socket.connect).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.connect).toHaveBeenCalledTimes(3);
    socket.io.fire('open');
    socket.accept();
    expect(getConnectionState()).toBe('connected');
  });

  it('stops the clock on any answer: accepted, refused, or dropped', async () => {
    ensureSocketSession();
    signIn(token('s1'));
    const socket = current();
    socket.io.fire('open');
    socket.accept();
    await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS * 2);
    expect(socket.disconnect).not.toHaveBeenCalled();
    expect(getConnectionState()).toBe('connected');

    socket.drop();
    socket.io.fire('open');
    socket.refuse('service.unavailable');
    await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS);
    // Only the refusal's own retry ran; the timeout did not close the socket on top of it.
    expect(socket.disconnect).not.toHaveBeenCalled();
  });

  it('forgets a pending timeout on sign-out', async () => {
    ensureSocketSession();
    signIn(token('s1'));
    const socket = current();
    socket.io.fire('open');

    signOut();
    await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS * 2);

    expect(socket.disconnect).toHaveBeenCalledTimes(1);
    expect(socket.connect).toHaveBeenCalledTimes(1);
    expect(getConnectionState()).toBe('offline');
  });
});
