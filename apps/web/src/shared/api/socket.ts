import {
  type ClientToServerEvents,
  type ServerToClientEvents,
  SOCKET_PATH,
  type SocketConnectErrorCode,
  type SocketHandshakeAuth,
} from '@app/contracts';
import { io, type Socket } from 'socket.io-client';
import { applyConnectionEvent, bindConnectionListeners, refusalOf } from './connection';
import { refreshAccessToken, sessionStore } from './session';

export type AppSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

let socket: AppSocket | undefined;

/**
 * The tab's one Socket.IO client (UL-184), on the page's own origin (no URL: Traefik routes
 * `/socket.io` to the api). It is created on first use with `autoConnect: false` and belongs to
 * the session, not to a page: `ensureSocketSession()` connects it when somebody signs in and
 * disconnects it when they sign out. Components only add and remove their own event listeners;
 * they never connect or disconnect it, and they read its state from `useConnectionStore`.
 *
 * The handshake carries the access token (`SocketHandshakeAuth` in `@app/contracts`). `auth` is a
 * function, not a value: Socket.IO calls it on every (re)connect, so a reconnect after a token
 * refresh sends the token the tab holds now, not the one it held when the socket was created.
 */
export function getSocket(): AppSocket {
  if (typeof window === 'undefined') {
    throw new Error('getSocket() runs in the browser only');
  }
  if (!socket) {
    socket = io({
      path: SOCKET_PATH,
      autoConnect: false,
      auth: (send) => {
        sentToken = sessionStore.getState().accessToken;
        // Without a token the server answers `auth.unauthorized`; nothing is sent in its place.
        send(sentToken === undefined ? {} : ({ token: sentToken } satisfies SocketHandshakeAuth));
      },
    });
    bindConnectionListeners(socket);
    bindRecovery(socket);
    bindHandshakeTimeout(socket);
  }
  return socket;
}

// --- Recovery: the cases Socket.IO does not retry by itself -------------------------------------
//
// Socket.IO reconnects after a network loss on its own. It does not after the server refused the
// handshake (a `connect_error` with the contract's `SocketConnectErrorData`) or dropped the socket
// (`io server disconnect`): then `socket.active` is false and nothing happens until `connect()`.

/** The token the last handshake carried, to tell "my token was refused" from "an older one was". */
let sentToken: string | undefined;
/** Refusals and server-side drops in a row since the last `connect`; picks the retry delay. */
let setbacks = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 30_000;

function retryDelay(attempt: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS);
}

function cancelRetry(): void {
  clearTimeout(retryTimer);
  retryTimer = undefined;
}

/** Connects again after `delayMs`, unless the session ended or the socket came back meanwhile. */
function retryIn(delayMs: number): void {
  cancelRetry();
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    if (!socket || socket.active || sessionStore.getState().accessToken === undefined) return;
    socket.connect();
  }, delayMs);
}

/**
 * The server refused the access token: get a new one and connect again. The first refusal is the
 * ordinary case (the 15-minute token ran out while the tab slept) and costs no wait. A refusal
 * right after a refresh is not ordinary, so from then on every round waits like any other retry.
 */
async function recoverFromUnauthorized(attempt: number): Promise<void> {
  const refused = sentToken;
  const current = sessionStore.getState().accessToken;
  // Signed out meanwhile, or nobody is signed in at all: there is nothing to recover.
  if (current === undefined) return;
  if (attempt > 0) applyConnectionEvent({ type: 'connect_error' });
  const delayMs = attempt === 0 ? 0 : retryDelay(attempt);
  // A REST call already refreshed the token while the handshake was on its way.
  if (current !== refused) {
    retryIn(delayMs);
    return;
  }

  let result: Awaited<ReturnType<typeof refreshAccessToken>>;
  try {
    result = await refreshAccessToken();
  } catch (error) {
    // The refresh itself broke (not an answer from the api): the same as "could not be asked".
    console.warn('socket: the token refresh failed', error);
    result = 'unavailable';
  }
  // Somebody else reopened the socket while the refresh was on its way (signed out and in
  // again): that connection is not this refusal's to judge.
  if (!socket || socket.active) return;
  const now = sessionStore.getState().accessToken;
  if (result === 'refreshed') {
    retryIn(delayMs);
  } else if (result === 'rejected') {
    // The session is over. A late answer about an older token must not end a newer session.
    // Dropping the token closes the socket (`ensureSocketSession`) and the gate shows the login.
    if (now === refused) sessionStore.setState({ accessToken: undefined });
  } else if (now !== undefined) {
    // The refresh could not be asked (no network, a 5xx): not a verdict, so keep trying.
    applyConnectionEvent({ type: 'connect_error' });
    retryIn(retryDelay(attempt));
  }
}

/** The handshake was refused, or the server dropped the socket: nothing retries it but us. */
function onSetback(code?: SocketConnectErrorCode): void {
  const attempt = setbacks;
  setbacks += 1;
  if (code === 'auth.unauthorized') void recoverFromUnauthorized(attempt);
  else retryIn(retryDelay(attempt));
}

// --- A handshake the server never answers ------------------------------------------------------
//
// Socket.IO's own `timeout` (20 s) covers opening the transport only. Once it is open the client
// sends the namespace handshake and waits for the answer without a limit, and the transport's
// heartbeat keeps the connection alive meanwhile: a server whose handshake middleware hangs (a
// stalled database behind the token or session check) would leave the tab `connecting` forever.

/** How long the server may take to accept or refuse the handshake once the transport is open. */
export const HANDSHAKE_TIMEOUT_MS = 20_000;

let handshakeTimer: ReturnType<typeof setTimeout> | undefined;

function cancelHandshakeTimer(): void {
  clearTimeout(handshakeTimer);
  handshakeTimer = undefined;
}

/**
 * Starts the clock each time the transport opens (the first connect and every reconnect), stops
 * it on any answer. Without one in time the attempt is given up like a refusal the client cannot
 * read: the socket is closed, the state reads `offline`, and the retry backs off as usual.
 */
function bindHandshakeTimeout(target: AppSocket): void {
  target.io.on('open', () => {
    cancelHandshakeTimer();
    handshakeTimer = setTimeout(() => {
      handshakeTimer = undefined;
      if (target.connected) return;
      target.disconnect();
      applyConnectionEvent({ type: 'connect_error' });
      onSetback();
    }, HANDSHAKE_TIMEOUT_MS);
  });
  target.on('connect', cancelHandshakeTimer);
  target.on('connect_error', cancelHandshakeTimer);
  target.on('disconnect', cancelHandshakeTimer);
}

function bindRecovery(target: AppSocket): void {
  target.on('connect', () => {
    setbacks = 0;
    cancelRetry();
  });
  target.on('connect_error', (error) => {
    // A failed attempt (no transport) leaves the socket active and Socket.IO retries it. A
    // refusal does not, whatever its code: one this client does not know yet is retried too.
    if (!target.active) onSetback(refusalOf(error));
  });
  target.on('disconnect', (reason) => {
    if (reason === 'io server disconnect') onSetback();
  });
}

// --- The session owns the connection ------------------------------------------------------------

/**
 * The device session a token belongs to (its `sid` claim), read without verifying anything: it
 * only tells a refreshed token of the same session from a sign-in as somebody else.
 */
function sessionOf(token: string): string | undefined {
  try {
    const payload = token.split('.')[1] ?? '';
    const claims: unknown = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    const sid = (claims as { sid?: unknown } | null)?.sid;
    return typeof sid === 'string' ? sid : undefined;
  } catch {
    return undefined;
  }
}

function sameSession(a: string, b: string): boolean {
  if (a === b) return true;
  const session = sessionOf(a);
  return session !== undefined && session === sessionOf(b);
}

function open(): void {
  cancelRetry();
  setbacks = 0;
  applyConnectionEvent({ type: 'open' });
  getSocket().connect();
}

function close(): void {
  cancelRetry();
  cancelHandshakeTimer();
  setbacks = 0;
  // Before a `connect` there is no `disconnect` event, so the state is set here as well.
  socket?.disconnect();
  applyConnectionEvent({ type: 'close' });
}

/** Follows the session: a token appeared, went away, or now belongs to another session. */
function follow(token: string | undefined, previous: string | undefined): void {
  if (token === previous) return;
  if (token === undefined) {
    close();
  } else if (previous === undefined) {
    open();
  } else if (!sameSession(token, previous)) {
    // Signed in as somebody else without signing out first: the open socket is still in the
    // previous user's rooms, so it must not live on.
    close();
    open();
  }
  // Otherwise the token was refreshed. The socket stays up; the next handshake sends the new one.
  // One that waits to try again (an outage of the refresh, UL-940) has no reason to wait longer.
  else if (retryTimer !== undefined) retryIn(0);
}

let unfollow: (() => void) | undefined;

/**
 * Ties the socket to the session, once per tab: connected while there is an access token (after
 * a sign-in or a restored session), disconnected when it goes away (sign-out, here or in another
 * tab, or a session the server ended). Called next to `ensureSessionHandlers()` at app start;
 * calling it again does nothing.
 */
export function ensureSocketSession(): void {
  if (unfollow || typeof window === 'undefined') return;
  unfollow = sessionStore.subscribe((state, previous) => {
    follow(state.accessToken, previous.accessToken);
  });
  follow(sessionStore.getState().accessToken, undefined);
}

/** Test-only: forgets the singleton and the session binding. Not exported from `@/shared/api`. */
export function resetSocket(): void {
  unfollow?.();
  unfollow = undefined;
  cancelRetry();
  cancelHandshakeTimer();
  setbacks = 0;
  sentToken = undefined;
  socket = undefined;
}
