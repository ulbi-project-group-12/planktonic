import {
  type ConnectionState,
  type SocketConnectErrorCode,
  SocketConnectErrorData,
} from '@app/contracts';
import { createStore, useStore } from 'zustand';
import type { AppSocket } from './socket';

/**
 * The tab's connection state (STACK §3.3, `useConnectionStore`). Transport state only: no server
 * data goes in here. The states and what each means are part of the realtime contract
 * (`ConnectionState` in `@app/contracts`); this file is the machine that moves between them.
 *
 * `syncing` means "connected, but the data on screen may be incomplete while the catch-up runs"
 * (§4.4, UL-130): from a `connect` while a catch-up is registered (`registerCatchUp`) until every
 * catch-up started for it has settled, and around a catch-up started on a live connection
 * (`syncWith`, a seq gap).
 */
export type { ConnectionState };

/**
 * What moves the state. `open` and `close` come from the session (`./socket`: sign-in and
 * sign-out), `sync_*` from the catch-up bookkeeping below, the rest are Socket.IO lifecycle
 * events as the listeners below see them.
 *
 * | From                    | Event                                   | State        |
 * |-------------------------|-----------------------------------------|--------------|
 * | (initial)               | —                                       | offline      |
 * | session                 | `open` (sign-in)                        | connecting   |
 * | session                 | `close` (sign-out)                      | offline      |
 * | socket                  | `connect`                               | syncing if a catch-up is registered, else connected |
 * | socket                  | `disconnect`, `io client disconnect`    | offline      |
 * | socket                  | `disconnect`, any other reason          | reconnecting |
 * | manager (`socket.io`)   | `reconnect_attempt`                     | reconnecting, but offline stays offline |
 * | socket                  | `connect_error`                         | offline; unchanged for `auth.unauthorized` |
 * | manager                 | `reconnect_error`, `reconnect_failed`   | offline      |
 *
 * So a network loss reads `connected → reconnecting`, then `connected` again if the first try
 * gets through, or `offline` as soon as one fails. Socket.IO keeps retrying with backoff, and
 * `offline` stays until a `connect`: the state does not flip on every attempt. A dead network is
 * often noticed only on the ping timeout (pingInterval + pingTimeout, ~45 s by default), so
 * `reconnecting` is not instant.
 *
 * `disconnect` keeps its reason. `io client disconnect` is our own `disconnect()` (sign-out).
 * `io server disconnect` (the server dropped us) is not retried by Socket.IO; `./socket` calls
 * `connect()` again, so it reads `reconnecting` like a network loss.
 *
 * A `connect_error` is either a failed attempt (no transport) or the server refusing the
 * handshake (`refused`, the contract's `SocketConnectErrorData`). `auth.unauthorized` is the one
 * refusal that leaves the state alone: `./socket` refreshes the access token and tries again at
 * once, and reports a plain `connect_error` if that does not work out.
 *
 * Only the socket's `connect` means connected: the manager's `reconnect` fires when the transport
 * opens, before the server has accepted the handshake. `reconnect_failed` fires only with a
 * finite `reconnectionAttempts` (the default is Infinity); it is mapped so a later config change
 * cannot leave a stale state.
 *
 * `sync_start` (`syncWith`) moves `connected` to `syncing` and `sync_done` (the last running
 * catch-up settled) moves `syncing` to `connected`; in any other state both are ignored, so a
 * catch-up that ends after a disconnect does not claim the connection is up.
 */
export type ConnectionEvent =
  | { type: 'open' }
  | { type: 'close' }
  | { type: 'connect'; sync: boolean }
  | { type: 'disconnect'; reason: string }
  | { type: 'connect_error'; refused?: SocketConnectErrorCode }
  | { type: 'reconnect_attempt'; attempt: number }
  | { type: 'reconnect_error' }
  | { type: 'reconnect_failed' }
  | { type: 'sync_start' }
  | { type: 'sync_done' };

/** Pure event → state step, so every transition is testable without a socket. */
export function nextConnectionState(
  state: ConnectionState,
  event: ConnectionEvent,
): ConnectionState {
  switch (event.type) {
    case 'open':
      return state === 'offline' ? 'connecting' : state;
    case 'connect':
      return event.sync ? 'syncing' : 'connected';
    case 'sync_start':
      return state === 'connected' ? 'syncing' : state;
    case 'sync_done':
      return state === 'syncing' ? 'connected' : state;
    case 'disconnect':
      return event.reason === 'io client disconnect' ? 'offline' : 'reconnecting';
    case 'reconnect_attempt':
      return state === 'offline' ? 'offline' : 'reconnecting';
    case 'connect_error':
      return event.refused === 'auth.unauthorized' ? state : 'offline';
    case 'close':
    case 'reconnect_error':
    case 'reconnect_failed':
      return 'offline';
  }
}

interface ConnectionStoreState {
  state: ConnectionState;
  /**
   * Whether the session is still starting: from `open` (a sign-in or a page load) through its
   * first `connect` and that connect's catch-up. It ends at the first state that is neither
   * `connecting` nor `syncing`, so a `syncing` after a reconnect (or a seq gap) has it `false`.
   * The banner uses it to hide a normal start, whatever state it mounts in.
   */
  sessionStarting: boolean;
}

// Nobody is signed in when the tab starts, so there is no connection and none is being opened.
const INITIAL: ConnectionStoreState = { state: 'offline', sessionStarting: false };

// Module-private: only the transport writes it (the listeners in this file and `./socket`).
// Components read it through `useConnectionStore`, which has no actions and no `setState`.
const connectionStore = createStore<ConnectionStoreState>()(() => INITIAL);

function apply(event: ConnectionEvent): void {
  connectionStore.setState(({ state, sessionStarting }) => {
    const next = nextConnectionState(state, event);
    const starting =
      event.type === 'open'
        ? next === 'connecting'
        : sessionStarting && (next === 'connecting' || next === 'syncing');
    return { state: next, sessionStarting: starting };
  });
}

/**
 * For `./socket` only (not exported from `@/shared/api`): the session's `open` and `close`, and
 * the `connect_error` of a token refresh that did not work out.
 */
export function applyConnectionEvent(
  event: Extract<ConnectionEvent, { type: 'open' | 'close' | 'connect_error' }>,
): void {
  apply(event);
}

/** Why the server refused the handshake, or `undefined` for a failed attempt (no transport). */
export function refusalOf(error: unknown): SocketConnectErrorCode | undefined {
  const data = SocketConnectErrorData.safeParse((error as { data?: unknown } | null)?.data);
  return data.success ? data.data.code : undefined;
}

/** Read-only selector hook over the connection store. */
export function useConnectionStore<T>(selector: (store: ConnectionStoreState) => T): T {
  return useStore(connectionStore, selector);
}

/** Current state outside React (tests, future non-React readers). */
export function getConnectionState(): ConnectionState {
  return connectionStore.getState().state;
}

/** Whether the session is still starting (`sessionStarting`), outside React. */
export function isSessionStarting(): boolean {
  return connectionStore.getState().sessionStarting;
}

/** A catch-up: brings the data on screen up to date after a (re)connect (UL-130). */
export type CatchUpTask = () => Promise<void>;

// Run on every `connect`. Module state like the store: the transport owns it, a feed registers.
const catchUps = new Set<CatchUpTask>();
// Catch-ups started and not yet settled. `syncing` ends when the last one does, so a catch-up from
// an earlier connection that ends late does not cut the current one short.
let running = 0;
// Bumped by the test reset: a catch-up started before it must not touch the new counter.
let generation = 0;

/** Runs `task`, counted as a running catch-up; never rejects (the task reports its own errors). */
async function track(task: () => Promise<unknown>): Promise<void> {
  const mine = generation;
  running += 1;
  try {
    await task();
  } catch (error) {
    console.warn('connection: a catch-up failed', error);
  } finally {
    if (mine === generation) {
      running -= 1;
      if (running === 0) apply({ type: 'sync_done' });
    }
  }
}

/**
 * Registers a catch-up to run on every `connect` (the first and each reconnect) and returns the
 * unregister. While any is registered, `connect` shows `syncing` until all of them settle. The
 * transport, not the caller, writes the state: a feed only says what to run (STACK §3.3).
 */
export function registerCatchUp(task: CatchUpTask): () => void {
  catchUps.add(task);
  return () => {
    catchUps.delete(task);
  };
}

/**
 * Runs a catch-up on a live connection (a seq gap in a live event, a remount on an already
 * connected socket) and shows `syncing` while it runs. Resolves when it settles; never rejects.
 */
export function syncWith(task: CatchUpTask): Promise<void> {
  apply({ type: 'sync_start' });
  return track(task);
}

/**
 * Runs a catch-up without moving the state: a channel opened on a live connection reads what it
 * missed while it was closed, which is not a reconnect, so the tab stays `connected` (no banner).
 * The task still counts as a running catch-up: a `syncing` shown meanwhile (a reconnect, a seq
 * gap) lasts until it settles too. Resolves when it settles; never rejects.
 */
export function runCatchUp(task: CatchUpTask): Promise<void> {
  return track(task);
}

/** Test-only: back to the initial state, no catch-ups. Not exported from `@/shared/api`. */
export function resetConnectionStore(): void {
  catchUps.clear();
  running = 0;
  generation += 1;
  connectionStore.setState(INITIAL, true);
}

/**
 * Attaches the lifecycle listeners that write the store. Called once per tab, by `getSocket()`
 * when it creates the singleton — never from a component, where `reactStrictMode` would attach
 * them twice. Returns the unbind for tests.
 */
export function bindConnectionListeners(socket: AppSocket): () => void {
  const onConnect = () => {
    const tasks = [...catchUps];
    apply({ type: 'connect', sync: tasks.length > 0 });
    if (tasks.length === 0) return;
    void track(() => Promise.allSettled(tasks.map((task) => task())));
  };
  const onDisconnect = (reason: string) => {
    apply({ type: 'disconnect', reason });
  };
  const onConnectError = (error: unknown) => {
    apply({ type: 'connect_error', refused: refusalOf(error) });
  };
  const onReconnectAttempt = (attempt: number) => {
    apply({ type: 'reconnect_attempt', attempt });
  };
  const onReconnectError = () => {
    apply({ type: 'reconnect_error' });
  };
  const onReconnectFailed = () => {
    apply({ type: 'reconnect_failed' });
  };

  socket.on('connect', onConnect);
  socket.on('disconnect', onDisconnect);
  socket.on('connect_error', onConnectError);
  socket.io.on('reconnect_attempt', onReconnectAttempt);
  socket.io.on('reconnect_error', onReconnectError);
  socket.io.on('reconnect_failed', onReconnectFailed);

  return () => {
    socket.off('connect', onConnect);
    socket.off('disconnect', onDisconnect);
    socket.off('connect_error', onConnectError);
    socket.io.off('reconnect_attempt', onReconnectAttempt);
    socket.io.off('reconnect_error', onReconnectError);
    socket.io.off('reconnect_failed', onReconnectFailed);
  };
}
