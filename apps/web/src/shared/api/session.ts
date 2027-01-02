'use client';

import {
  type EmailLinkVerifyRequest,
  EmailLinkVerifyResponseSchema,
  type GithubCompleteRequest,
  GithubCompleteResponseSchema,
  type LoginRequest,
  LoginResponseSchema,
  LoginTwoFactorRequiredResponseSchema,
  LogoutResponseSchema,
  type PasskeyAuthenticationCredential,
  RefreshResponseSchema,
} from '@app/contracts';
import { PRODUCT_SLUG } from '@app/config/product';
import { createStore } from 'zustand/vanilla';
import { forgetProfileLocale } from '@/shared/i18n';
import {
  authGithubComplete,
  authAppleSignIn,
  authGoogleSignIn,
  authLogin,
  authPasskeyLogin,
  authTwoFactorLogin,
  authVerifyEmailLink,
  getAuthLogoutUrl,
} from './generated/api';
import {
  ApiError,
  apiFetch,
  setAccessTokenProvider,
  setRefreshHandler,
  tokenSessionId,
  tokenUserId,
  type RefreshReason,
  type RefreshResult,
} from './http-client';
import { bumpSessionGeneration, getSessionGeneration } from './session-generation';
import { endRefreshPause, pauseRefresh, refreshPauseLeft } from './refresh-pause';
import { routes } from '@/shared/config';
import { clearStoredSends } from './outbox-storage';
import { forgetPushSubscription, rebindPushSubscription } from './push-binding';

interface SessionState {
  accessToken: string | undefined;
  restoreStatus: 'idle' | 'pending' | 'done' | 'error';
  /** The visitor left with the sign-out button, so the login screen needs no return address. */
  signedOut?: boolean;
}

export const sessionStore = createStore<SessionState>()(() => ({
  accessToken: undefined,
  restoreStatus: 'idle',
}));

let sessionsLost = 0;
// The first subscriber of the store, so every later one already reads the new stamp.
sessionStore.subscribe((state, previous) => {
  if (previous.accessToken !== undefined && state.accessToken === undefined) sessionsLost += 1;
});

/**
 * Names the session this tab is in now. Read it before a request (in `onMutate`, or before the
 * first `await`) and compare afterwards: a late answer of another session must not reach the
 * cache, cookies, storage, a store, a toast, a form or the address bar.
 *
 * It changes on sign-out here (at the click), sign-out in another tab, a rejected refresh and a
 * change of account, and stays the same through an ordinary token refresh. The session
 * generation alone misses a sign-out in another tab and a rejected refresh, which only take the
 * token: they cannot bump it without aborting a sign-in under way (`startSession`).
 */
export function getSessionStamp(): string {
  return `${String(getSessionGeneration())}:${String(sessionsLost)}`;
}

/**
 * For a request that waited (in a queue, before a retry): refuses it once its session has ended,
 * or it would go out with the next one's token. Thrown as a 401, which nothing retries.
 */
export function assertSessionStamp(stamp: string): void {
  if (stamp !== getSessionStamp()) throw new ApiError(401, undefined);
}

const stampsByVariables = new WeakMap<object, string>();

/**
 * For a mutation whose `onMutate` awaits (or that has a `scope`): names the session it starts in,
 * and keeps the name under its variables, because `mutationFn` is not given what `onMutate`
 * returned. Call it before the first `await`; `mutationFn` then calls `assertNotedSession`.
 */
export function noteSessionStamp(variables: object): string {
  const stamp = getSessionStamp();
  stampsByVariables.set(variables, stamp);
  return stamp;
}

/**
 * Refuses to send a mutation once the session noted for it has ended. The queue of a `scope` is no
 * protection: `queryClient.clear()` empties it, and a mutation still in `onMutate` then runs.
 */
export function assertNotedSession(variables: object): void {
  assertSessionStamp(stampsByVariables.get(variables) ?? 'not noted');
}

let refreshPromise: Promise<RefreshResult> | undefined;
let refreshPromiseGeneration: number | undefined;
let refreshReason: RefreshReason = 'background';
let sessionQueue: Promise<void> | undefined;
const SESSION_LOCK_NAME = `__${PRODUCT_SLUG}_session`;
const LOGOUT_TIMEOUT_MS = 5_000;
// Much longer than an ordinary request. The api replaces the cookie's token before it answers and
// gives a web session no second try with the old one (ADR-0008): giving up on an answer still under
// way would make the next refresh look like a stolen token and end the session. The limit is only
// for a connection that is dead: until then the refresh holds the session lock of every tab.
const REFRESH_TIMEOUT_MS = 120_000;
export const SIGNED_OUT_FLAG_KEY = `__${PRODUCT_SLUG}_signed_out`;

function setSignedOutFlag(): void {
  try {
    localStorage.setItem(SIGNED_OUT_FLAG_KEY, crypto.randomUUID());
  } catch {
    // Ignore storage failures (e.g. private mode).
  }
}

function getSignedOutFlag(): string | null {
  try {
    return localStorage.getItem(SIGNED_OUT_FLAG_KEY);
  } catch {
    // Ignore storage failures.
    return null;
  }
}

function hasSignedOutFlag(): boolean {
  return getSignedOutFlag() !== null;
}

/**
 * Whether nobody is signed in in this browser, in any tab: the sign-out button was pressed and no
 * sign-in has finished since. `false` after a session that merely expired: nothing tells that
 * apart from an account signed in in another tab.
 */
export function isBrowserSignedOut(): boolean {
  return hasSignedOutFlag();
}

function hasNewerSignedOutFlag(previous: string | null): boolean {
  const current = getSignedOutFlag();
  return current !== null && current !== previous;
}

function clearSignedOutFlagIfMatch(expected: string | null): void {
  try {
    if (localStorage.getItem(SIGNED_OUT_FLAG_KEY) === expected) {
      localStorage.removeItem(SIGNED_OUT_FLAG_KEY);
    }
  } catch {
    // Ignore storage failures.
  }
}

export function clearSignedOutFlag(): void {
  try {
    localStorage.removeItem(SIGNED_OUT_FLAG_KEY);
  } catch {
    // Ignore storage failures.
  }
}

/**
 * The user the shared refresh cookie belongs to, for the other tabs: written under the session lock
 * whenever a sign-in or a refresh in this browser gets a token.
 */
export const COOKIE_USER_KEY = `__${PRODUCT_SLUG}_session_user`;

function noteCookieUser(accessToken: string): void {
  try {
    // First, so that a failed write leaves no name of somebody else behind.
    localStorage.removeItem(COOKIE_USER_KEY);
    localStorage.setItem(COOKIE_USER_KEY, tokenUserId(accessToken) ?? '');
  } catch {
    // Ignore storage failures: the answer of the refresh still tells whose session it is.
  }
}

/** Whether somebody else has signed in in another tab since this tab got `accessToken`. */
function isCookieOfAnotherUser(accessToken: string | undefined): boolean {
  const own = accessToken === undefined ? undefined : tokenUserId(accessToken);
  try {
    const user = localStorage.getItem(COOKIE_USER_KEY);
    return Boolean(own && user && user !== own);
  } catch {
    return false;
  }
}

function withSessionLock<T>(operation: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && 'locks' in navigator) {
    return navigator.locks.request(SESSION_LOCK_NAME, operation);
  }

  const result = sessionQueue ? sessionQueue.then(operation, operation) : operation();
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  sessionQueue = tail;
  void tail.then(() => {
    if (sessionQueue === tail) sessionQueue = undefined;
  });
  return result;
}

/**
 * Whether `next` names somebody else than `previous`. A token that cannot be read proves nothing,
 * so it never counts as a switch.
 */
function isAnotherUser(previous: string | undefined, next: string): boolean {
  const previousUser = previous === undefined ? undefined : tokenUserId(previous);
  const nextUser = tokenUserId(next);
  return previousUser !== undefined && nextUser !== undefined && nextUser !== previousUser;
}

/** The invitation and email confirmation pages: any signed-in user may open them. */
function isForAnyUser(pathname: string): boolean {
  return (
    pathname === routes.invite() ||
    pathname === routes.verifyEmail() ||
    /^\/channel-invite\/[^/]/.test(pathname)
  );
}

/**
 * Somebody signed in as another user in a neighbour tab without signing out (UL-804), and the
 * shared refresh cookie now belongs to them. This page never takes the new token: everything the
 * previous user started here loses its token and generation, and the app loads again, where the
 * restore signs the new user in with empty memory. It cannot loop: a page that has just loaded has
 * no previous user to differ from.
 *
 * The stored unsent messages stay as they are: they may belong to another live tab or to whoever
 * signed in since, and nobody is ever shown or sends another account's (`restorePendingSends`).
 */
function leaveReplacedSession(): void {
  bumpSessionGeneration();
  // The language belonged to the previous user (UL-451). The new one's comes back with the profile.
  forgetProfileLocale();
  // `pending` keeps the gate on its spinner instead of the login screen until the page is gone.
  sessionStore.setState({ accessToken: undefined, restoreStatus: 'pending' });
  // Back can bring this page from the browser's cache, still waiting: load it afresh.
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) window.location.reload();
  });
  // A page for whoever is signed in stays: it was opened from a link that is not kept elsewhere
  // (UL-837). Any other may belong to the previous user's workspace.
  if (isForAnyUser(window.location.pathname)) window.location.reload();
  else window.location.replace(routes.workspaces());
}

let refreshTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Asks again once the pause is over, whether or not anything on the page needs it: the reads that
 * failed meanwhile wait for the new token instead of asking one by one.
 */
function refreshAfterPause(): void {
  clearTimeout(refreshTimer);
  const stamp = getSessionStamp();
  refreshTimer = setTimeout(() => void retryRefresh(stamp), refreshPauseLeft());
}

async function retryRefresh(stamp: string): Promise<void> {
  refreshTimer = undefined;
  const { accessToken, restoreStatus } = sessionStore.getState();
  if (accessToken === undefined && restoreStatus !== 'error') return;
  if (stamp !== getSessionStamp()) return;
  const result = await refreshAccessToken();
  if (result === 'unavailable' || stamp !== getSessionStamp()) return;
  // Also ends the "could not restore the session" screen, which has no token to start with.
  sessionStore.setState({
    restoreStatus: 'done',
    ...(result === 'rejected' ? { accessToken: undefined } : {}),
  });
}

/** The browser is back online: no reason to sit out the pause. */
function onOnline(): void {
  if (refreshTimer === undefined) return;
  clearTimeout(refreshTimer);
  endRefreshPause();
  void retryRefresh(getSessionStamp());
}

/**
 * One refresh at a time in the browser: the tab shares one promise, the tabs share the session
 * lock. After a temporary failure nobody asks until the pause is over (`refresh-pause`), and the
 * answer is `unavailable` at once. What the person sends waits 2 s at most (up to 30 s when a 429
 * asks for it), a page load and its retry button do not wait.
 *
 * Only a 401 says that there is no session to continue: the refresh credentials are missing,
 * expired or revoked. A 404 or 405 comes from a proxy or the web server while the api is away.
 */
export async function refreshAccessToken(
  reason: RefreshReason = 'background',
): Promise<RefreshResult> {
  const { accessToken: previousToken, restoreStatus } = sessionStore.getState();
  if (restoreStatus === 'done' && previousToken === undefined) return 'unavailable';
  // The sign-out button was pressed in this browser, maybe in another tab. Until the server ends
  // the session itself, the refresh cookie still works, so a tab that kept its token must not
  // use it to stay signed in.
  if (hasSignedOutFlag()) return 'rejected';

  const stamp = getSessionStamp();
  const generation = getSessionGeneration();
  if (refreshPromise && refreshPromiseGeneration === generation) {
    // The shared refresh may still wait for the lock: it goes by the more urgent reason.
    if (reason !== 'background') refreshReason = reason;
    return refreshPromise;
  }

  refreshPromiseGeneration = generation;
  refreshReason = reason;
  refreshPromise = withSessionLock(async () => {
    try {
      // The session may have ended while this waited for the lock: nothing is sent for it then.
      if (stamp !== getSessionStamp()) return 'unavailable';
      if (hasSignedOutFlag()) return 'rejected';
      // What nobody pressed must not replace the refresh token of whoever signed in in another tab.
      if (refreshReason === 'background' && isCookieOfAnotherUser(previousToken)) {
        leaveReplacedSession();
        return 'unavailable';
      }
      // Read under the lock: the tab that held it may have just failed.
      if (refreshPauseLeft(refreshReason) > 0) {
        refreshAfterPause();
        return 'unavailable';
      }
      const { accessToken } = RefreshResponseSchema.parse(
        await apiFetch('/api/auth/refresh', { method: 'POST', timeoutMs: REFRESH_TIMEOUT_MS }),
      );
      noteCookieUser(accessToken);
      endRefreshPause();
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
      // signIn/signOut happened while the refresh was in flight: do not touch the new session.
      if (getSessionGeneration() !== generation) return 'unavailable';
      // Another tab signed out while this refresh was in flight.
      if (hasSignedOutFlag()) return 'rejected';
      if (isAnotherUser(previousToken, accessToken)) {
        leaveReplacedSession();
        return 'unavailable';
      }
      sessionStore.setState({ accessToken });
      return 'refreshed';
    } catch (error) {
      const answer = error instanceof ApiError ? error : undefined;
      if (answer?.status === 401) return 'rejected';
      pauseRefresh(answer?.retryAfterMs, answer?.status === 429);
      refreshAfterPause();
      return 'unavailable';
    } finally {
      // Only the refresh that is currently registered clears the shared slot; a newer
      // generation's refresh must stay visible to its own callers.
      if (refreshPromiseGeneration === generation) {
        refreshPromise = undefined;
        refreshPromiseGeneration = undefined;
      }
    }
  });

  return refreshPromise;
}

export async function restoreSession(): Promise<void> {
  const { restoreStatus } = sessionStore.getState();
  if (restoreStatus !== 'idle' && restoreStatus !== 'error') return;

  // The user explicitly signed out in this browser, but the server revocation may have failed.
  // Do not silently restore the session from the refresh cookie until the user signs in again.
  // `signedOut` stays as it is: only the sign-out button drops the return address, and a later
  // visit to a deep link still comes back to it after the login.
  if (hasSignedOutFlag()) {
    sessionStore.setState({ restoreStatus: 'done' });
    return;
  }

  const generation = getSessionGeneration();
  sessionStore.setState({ restoreStatus: 'pending' });
  const result = await refreshAccessToken('page');
  // A newer session already has its own token; do not clear it because restore failed.
  if (getSessionGeneration() !== generation) return;
  sessionStore.setState({
    restoreStatus: result === 'unavailable' ? 'error' : 'done',
    ...(result === 'rejected' ? { accessToken: undefined } : {}),
  });
}

let watchingOtherTabs = false;

/**
 * The sign-out button was pressed in another tab of this browser: this tab forgets its token at
 * once, so the gate takes it to the login screen instead of leaving the previous account's pages
 * on screen until its next request. The generation stays as it is: a sign-in already under way
 * here decides by the marker itself.
 */
function onStorage(event: StorageEvent): void {
  if (event.key !== SIGNED_OUT_FLAG_KEY || event.newValue === null) return;
  // A sign-in that finished since then removed the marker; its session is not the one that ended.
  if (getSignedOutFlag() !== event.newValue) return;
  const { accessToken, restoreStatus } = sessionStore.getState();
  if (accessToken !== undefined) {
    sessionStore.setState({ accessToken: undefined, signedOut: true, restoreStatus: 'done' });
  } else if (restoreStatus === 'error') {
    // Nothing is left to restore, so the "could not restore the session" screen gives way to the
    // login screen. `signedOut` stays as it is: this tab keeps its address to come back to.
    sessionStore.setState({ restoreStatus: 'done' });
  }
}

export function ensureSessionHandlers(): void {
  if (!watchingOtherTabs && typeof window !== 'undefined') {
    watchingOtherTabs = true;
    window.addEventListener('storage', onStorage);
    window.addEventListener('online', onOnline);
  }
  setAccessTokenProvider(
    () => sessionStore.getState().accessToken,
    // Refresh rejected the session credentials.
    // A late answer to a request sent with an older token must not end a newer session.
    (rejected) => {
      if (sessionStore.getState().accessToken === rejected) {
        sessionStore.setState({ accessToken: undefined });
      }
    },
  );
  setRefreshHandler(refreshAccessToken);
}

let stopPushBinding: (() => void) | undefined;

/**
 * Web push follows the signed-in account (UL-361): each time a session starts (after a sign-in,
 * or on load with a restored one) this browser's existing subscription is sent again, and the api
 * rebinds it to the new session. A tab that already holds a token can get one of another session of
 * the same user (a new sign-in here, or a refresh after one in a neighbour tab); a plain refresh
 * keeps the session and sends nothing. Called next to `ensureSessionHandlers()` at app start.
 */
export function ensurePushBinding(): void {
  if (stopPushBinding) return;
  if (sessionStore.getState().accessToken) void rebindPushSubscription();
  stopPushBinding = sessionStore.subscribe((state, previous) => {
    const { accessToken } = state;
    if (!accessToken || accessToken === previous.accessToken) return;
    const isSameSession =
      previous.accessToken !== undefined &&
      tokenSessionId(previous.accessToken) === tokenSessionId(accessToken);
    if (!isSameSession) void rebindPushSubscription();
  });
}

/** Tests only: drop the watcher so each test starts clean. */
export function resetPushBindingForTests(): void {
  stopPushBinding?.();
  stopPushBinding = undefined;
}

export type PasswordSignInResult =
  { kind: 'signed_in' } | { kind: 'two_factor_required'; ticket: string };

/**
 * Password sign-in either starts the session directly or stops at the api's second-factor
 * challenge. The challenge is intentionally a 401: no access token exists yet, and the ticket
 * only names the server-side row that may complete this one login.
 */
export async function signIn(credentials: LoginRequest): Promise<PasswordSignInResult> {
  try {
    await startSession(() => authLogin(credentials));
    return { kind: 'signed_in' };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      const challenge = LoginTwoFactorRequiredResponseSchema.safeParse(error.body);
      if (challenge.success) {
        return { kind: 'two_factor_required', ticket: challenge.data.twoFactorTicket };
      }
    }
    throw error;
  }
}

export type TwoFactorSignInCompletion = { accepted: true; next?: string } | { accepted: false };

/** Completes the shared second step of sign-in and starts the session like any other sign-in. */
export async function completeTwoFactorSignIn(
  ticket: string,
  code: string,
): Promise<TwoFactorSignInCompletion> {
  const result = await startSession(() => authTwoFactorLogin({ ticket, code }));
  if (!result.accepted) return { accepted: false };
  const parsed = LoginResponseSchema.safeParse(result.body);
  const next = parsed.success ? parsed.data.next : undefined;
  return next ? { accepted: true, next } : { accepted: true };
}

/**
 * Signs in with the token of an emailed link or with the address and the letter's code. Resolves
 * with the return address the api kept with the link (`/invite/…`), unchecked: callers pass it
 * through `routes.afterLogin`.
 */
export async function signInWithEmailLink(proof: EmailLinkVerifyRequest): Promise<EmailLinkSignIn> {
  try {
    const result = await startSession(() => authVerifyEmailLink(proof));
    if (!result.accepted) return { accepted: false };
    const parsed = EmailLinkVerifyResponseSchema.safeParse(result.body);
    return parsed.success && parsed.data.next
      ? { accepted: true, next: parsed.data.next }
      : { accepted: true };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      const challenge = LoginTwoFactorRequiredResponseSchema.safeParse(error.body);
      if (challenge.success) {
        return {
          accepted: true,
          kind: 'two_factor_required',
          ticket: challenge.data.twoFactorTicket,
        };
      }
    }
    throw error;
  }
}

/**
 * `accepted: false`: the api answered, but a sign-out in another tab (or a newer sign-in) won
 * the race, so this tab keeps no session and the caller must not carry on as if signed in.
 */
export type EmailLinkSignIn =
  | { accepted: true; kind?: undefined; next?: string }
  | { accepted: true; kind: 'two_factor_required'; ticket: string }
  | { accepted: false };

/**
 * Signs in with a passkey's assertion (UL-531). A passkey with user verification covers both
 * factors, so there is no second-factor step. `accepted: false`: a sign-out in another tab or a
 * newer sign-in won the race.
 */
export async function signInWithPasskey(
  credential: PasskeyAuthenticationCredential,
): Promise<{ accepted: boolean }> {
  const result = await startSession(() => authPasskeyLogin({ credential }));
  return { accepted: result.accepted };
}

/**
 * Signs in with the one-time ticket of the GitHub flow's redirect (UL-160). Resolves with the
 * return address the api kept with the flow's state (`/invite/…`), unchecked: callers pass it
 * through `routes.afterLogin`. An account with two-factor authentication gets the second-factor
 * challenge instead (UL-495): GitHub proves the identity, not how the person signed in there.
 */
export async function signInWithGithub(ticket: GithubCompleteRequest): Promise<EmailLinkSignIn> {
  try {
    const result = await startSession(() => authGithubComplete(ticket));
    if (!result.accepted) return { accepted: false };
    const parsed = GithubCompleteResponseSchema.safeParse(result.body);
    return parsed.success && parsed.data.next
      ? { accepted: true, next: parsed.data.next }
      : { accepted: true };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      const challenge = LoginTwoFactorRequiredResponseSchema.safeParse(error.body);
      if (challenge.success) {
        return {
          accepted: true,
          kind: 'two_factor_required',
          ticket: challenge.data.twoFactorTicket,
        };
      }
    }
    throw error;
  }
}

/**
 * Sign in with Apple (UL-523): the identity token and authorization code Sign in with Apple JS
 * returned, plus the name Apple shares on the first authorization only.
 */
export async function signInWithApple(
  request: Parameters<typeof authAppleSignIn>[0],
): Promise<PasswordSignInResult> {
  try {
    await startSession(() => authAppleSignIn(request));
    return { kind: 'signed_in' };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      const challenge = LoginTwoFactorRequiredResponseSchema.safeParse(error.body);
      if (challenge.success) {
        return { kind: 'two_factor_required', ticket: challenge.data.twoFactorTicket };
      }
    }
    throw error;
  }
}

/**
 * Signs in with a Google ID token (UL-526): the same answers as a password sign-in, including the
 * second-factor challenge of an account with two-factor authentication.
 */
export async function signInWithGoogle(
  request: Parameters<typeof authGoogleSignIn>[0],
): Promise<PasswordSignInResult> {
  try {
    await startSession(() => authGoogleSignIn(request));
    return { kind: 'signed_in' };
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      const challenge = LoginTwoFactorRequiredResponseSchema.safeParse(error.body);
      if (challenge.success) {
        return { kind: 'two_factor_required', ticket: challenge.data.twoFactorTicket };
      }
    }
    throw error;
  }
}

type SessionStart = { accepted: true; body: unknown } | { accepted: false };

/**
 * Every sign-in method ends here: `request` answers with an access token (and sets the refresh
 * cookie), and the session store takes it over unless a sign-out or another sign-in won the race.
 */
async function startSession(request: () => Promise<unknown>): Promise<SessionStart> {
  let result: SessionStart = { accepted: false };
  const signedOutFlag = getSignedOutFlag();
  const generation = bumpSessionGeneration();
  await withSessionLock(async () => {
    if (getSessionGeneration() !== generation) return;
    if (hasNewerSignedOutFlag(signedOutFlag)) {
      sessionStore.setState({ accessToken: undefined, signedOut: true, restoreStatus: 'done' });
      return;
    }
    try {
      const body = await request();
      const { accessToken } = LoginResponseSchema.parse(body);
      noteCookieUser(accessToken);
      if (getSessionGeneration() !== generation) return;
      if (hasNewerSignedOutFlag(signedOutFlag)) {
        sessionStore.setState({ accessToken: undefined, signedOut: true, restoreStatus: 'done' });
        return;
      }
      ensureSessionHandlers();
      clearSignedOutFlagIfMatch(signedOutFlag);
      bumpSessionGeneration();
      sessionStore.setState({ accessToken, signedOut: false, restoreStatus: 'done' });
      result = { accepted: true, body };
    } catch (error) {
      if (hasNewerSignedOutFlag(signedOutFlag)) {
        sessionStore.setState({ accessToken: undefined, signedOut: true, restoreStatus: 'done' });
      } else if (getSessionGeneration() === generation) {
        // A sign-out that was still in flight when this sign-in began skipped its own cleanup
        // (the generation had moved on), so the token it meant to drop is dropped here.
        sessionStore.setState({
          restoreStatus: 'done',
          ...(signedOutFlag !== null ? { accessToken: undefined } : {}),
        });
      }
      throw error;
    }
  });
  return result;
}

/**
 * Revokes the server refresh credentials and forgets the access token. The caller drops cached
 * API data and leaves the closed pages. Local state is cleared even if the revocation request
 * fails, so the user is not trapped on a broken network.
 */
export async function signOut(): Promise<void> {
  const generation = bumpSessionGeneration();
  const clearLocalSession = () => {
    if (getSessionGeneration() !== generation) return;
    // Discard refreshes that started while logout was in flight.
    bumpSessionGeneration();
    sessionStore.setState({ accessToken: undefined, signedOut: true, restoreStatus: 'done' });
  };
  // Mark the browser as explicitly signed out even before the server request, so a failed
  // revocation cannot be recovered by simply reloading the page.
  setSignedOutFlag();
  const isFlagStored = hasSignedOutFlag();
  // The saved language belonged to the account (UL-451); the switcher's cookie keeps the
  // language on screen for the next visitor.
  forgetProfileLocale();
  // Unsent messages kept for a reload (UL-194) belong to the account that is leaving.
  const { accessToken } = sessionStore.getState();
  void clearStoredSends(accessToken === undefined ? undefined : tokenUserId(accessToken));
  let localTimeout: ReturnType<typeof setTimeout> | undefined;
  const localCleanup = new Promise<void>((resolve) => {
    localTimeout = setTimeout(() => {
      clearLocalSession();
      resolve();
    }, LOGOUT_TIMEOUT_MS);
  });
  let markLogoutSent: () => void = () => undefined;
  const logoutSent = new Promise<void>((resolve) => {
    markLogoutSent = resolve;
  });
  const logout = async (): Promise<boolean> => {
    const controller = new AbortController();
    const requestTimeout = setTimeout(() => {
      controller.abort();
    }, LOGOUT_TIMEOUT_MS);
    try {
      // Logout uses the refresh cookie. A 401 here must not trigger a token refresh.
      // No `keepalive`: the answer clears the refresh cookie, and one that outlives a reload could
      // clear the cookie of a sign-in made since.
      const request = fetch(getAuthLogoutUrl(), {
        method: 'POST',
        credentials: 'same-origin',
        signal: controller.signal,
      });
      markLogoutSent();
      const response = await request;
      if (response.ok) LogoutResponseSchema.parse(await response.json());
      return response.ok;
    } finally {
      clearTimeout(requestTimeout);
    }
  };
  // Waits for the session lock only (a refresh or a sign-in under way in some tab), never for push.
  const serverLogout = withSessionLock(logout);
  const loggedOut = serverLogout.catch(() => false).finally(markLogoutSent);
  // Web push belonged to the account (UL-361). It never holds up the sign-out (UL-1078).
  forgetPushSubscription({
    accessToken,
    logoutSent,
    loggedOut,
    // A finished sign-in in any tab removes the marker. Without storage only this tab can tell, by
    // a token that is not the one that left: a sign-in that was refused brings none.
    mayDrop: () => {
      if (isFlagStored) return isBrowserSignedOut();
      const current = sessionStore.getState().accessToken;
      return current === undefined || current === accessToken;
    },
  });
  try {
    await Promise.race([serverLogout, localCleanup]);
  } catch {
    // Best-effort: the server cookie may already be expired or the network may be down.
  } finally {
    clearTimeout(localTimeout);
    clearLocalSession();
  }
}
