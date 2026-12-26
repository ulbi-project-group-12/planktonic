import { io } from 'socket.io-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetConnectionStore } from './connection';
import { apiFetch, setAccessTokenProvider, setRefreshHandler } from './http-client';
import {
  clearSignedOutFlag,
  COOKIE_USER_KEY,
  ensureSessionHandlers,
  refreshAccessToken,
  restoreSession,
  SIGNED_OUT_FLAG_KEY,
  sessionStore,
} from './session';
import { getSessionGeneration } from './session-generation';
import { ensureSocketSession, resetSocket } from './socket';
import { rememberProfileLocale } from '@/shared/i18n';

vi.mock('socket.io-client', () => ({ io: vi.fn() }));

/** A token shaped like the api's; `n` tells two tokens of one user apart. */
function tokenOf(user: string, n = 0): string {
  return `header.${btoa(JSON.stringify({ sub: user, sid: `session-of-${user}`, n }))}.signature`;
}

const ADA = tokenOf('ada');
const BOB = tokenOf('bob');

const replace = vi.fn();
const reload = vi.fn();
const openPath = (pathname: string) =>
  vi.stubGlobal('location', { replace, reload, pathname, protocol: 'http:' });
/** Every token the store held during the test. */
let heldTokens: (string | undefined)[] = [];
let stopWatching: () => void;

beforeEach(() => {
  openPath('/workspaces/team/channels/1');
  sessionStore.setState({ accessToken: ADA, restoreStatus: 'done', signedOut: false });
  ensureSessionHandlers();
  heldTokens = [];
  stopWatching = sessionStore.subscribe((state) => heldTokens.push(state.accessToken));
});

afterEach(() => {
  stopWatching();
  resetSocket();
  resetConnectionStore();
  sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle', signedOut: false });
  setAccessTokenProvider(undefined);
  setRefreshHandler(undefined);
  clearSignedOutFlag();
  localStorage.removeItem(COOKIE_USER_KEY);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  replace.mockReset();
  reload.mockReset();
});

/** The api: a refresh answers with `refreshed`, everything else refuses any token but it. */
function mockApi(refreshed: string) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
    if (url === '/api/auth/refresh') {
      return Promise.resolve(Response.json({ accessToken: refreshed }));
    }
    const sent = new Headers(init?.headers).get('Authorization');
    return Promise.resolve(
      sent === `Bearer ${refreshed}`
        ? Response.json({ ok: true })
        : Response.json({ message: 'Unauthorized' }, { status: 401 }),
    );
  });
}

function sentTokens(fetcher: ReturnType<typeof mockApi>): (string | null)[] {
  return fetcher.mock.calls
    .filter(([url]) => url !== '/api/auth/refresh')
    .map(([, init]) => new Headers(init?.headers).get('Authorization'));
}

describe('another account signed in from a neighbour tab (UL-804)', () => {
  it('drops the request that asked for the refresh and opens the app again', async () => {
    const fetcher = mockApi(BOB);
    const generation = getSessionGeneration();

    await expect(apiFetch('/api/resource', { method: 'POST' })).rejects.toMatchObject({
      status: 401,
    });
    // What the previous user's page still tries before it is gone.
    await expect(apiFetch('/api/later', { method: 'POST' })).rejects.toMatchObject({ status: 401 });

    expect(sentTokens(fetcher)).toEqual([`Bearer ${ADA}`, null]);
    expect(heldTokens).not.toContain(BOB);
    // Waiting read marks, saves and drafts give up on a new generation.
    expect(getSessionGeneration()).not.toBe(generation);
    expect(sessionStore.getState()).toMatchObject({
      accessToken: undefined,
      restoreStatus: 'pending',
    });
    expect(replace).toHaveBeenCalledExactlyOnceWith('/workspaces');
  });

  it('reopens once when several requests wait for the same refresh', async () => {
    const fetcher = mockApi(BOB);

    const results = await Promise.allSettled([
      apiFetch('/api/one'),
      apiFetch('/api/two'),
      apiFetch('/api/three'),
      refreshAccessToken(),
    ]);

    expect(results.map((result) => result.status)).toEqual([
      'rejected',
      'rejected',
      'rejected',
      'fulfilled',
    ]);
    expect(fetcher.mock.calls.filter(([url]) => url === '/api/auth/refresh')).toHaveLength(1);
    expect(sentTokens(fetcher)).toEqual(Array(3).fill(`Bearer ${ADA}`));
    expect(heldTokens).not.toContain(BOB);
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it('closes the socket and does not reconnect it as the new user', async () => {
    const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
    const on = (event: string, handler: (...args: unknown[]) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    };
    const socket = {
      active: true,
      connected: false,
      on,
      io: { on },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
    vi.mocked(io).mockReturnValue(socket as unknown as ReturnType<typeof io>);
    mockApi(BOB);
    ensureSocketSession();
    const { auth } = vi.mocked(io).mock.calls.at(-1)?.[0] as unknown as {
      auth: (send: (data: object) => void) => void;
    };
    const send = vi.fn();
    auth(send);
    expect(send).toHaveBeenLastCalledWith({ token: ADA });

    socket.active = false;
    const refused = Object.assign(new Error('refused'), { data: { code: 'auth.unauthorized' } });
    for (const handler of handlers.get('connect_error') ?? []) handler(refused);
    await vi.waitFor(() => {
      expect(replace).toHaveBeenCalledTimes(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(socket.disconnect).toHaveBeenCalled();
    expect(socket.connect).toHaveBeenCalledTimes(1);
    auth(send);
    expect(send).toHaveBeenLastCalledWith({});
  });

  it('signs the new user in after the reload, without another one', async () => {
    mockApi(BOB);
    await refreshAccessToken();

    // The reload: an empty store, the same cookie.
    sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle' });
    await restoreSession();
    await refreshAccessToken();

    expect(sessionStore.getState()).toMatchObject({ accessToken: BOB, restoreStatus: 'done' });
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it('loads afresh when Back brings the abandoned page from the browser cache', async () => {
    mockApi(BOB);
    await refreshAccessToken();

    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    expect(reload).not.toHaveBeenCalled();
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(reload).toHaveBeenCalled();
  });

  it.each(['/invite', '/verify-email', '/channel-invite/team/channel-id/invite-id'])(
    'loads %s again for the new user instead of leaving it (UL-837)',
    async (pathname) => {
      openPath(pathname);
      mockApi(BOB);
      await refreshAccessToken();
      expect(reload).toHaveBeenCalledTimes(1);
      expect(replace).not.toHaveBeenCalled();
      expect(heldTokens).not.toContain(BOB);
    },
  );

  it.each(['/', '/settings/profile', '/workspaces/invite', '/invitees', '/channel-invite'])(
    'leaves %s for the start page',
    async (pathname) => {
      openPath(pathname);
      mockApi(BOB);
      await refreshAccessToken();
      expect(replace).toHaveBeenCalledExactlyOnceWith('/workspaces');
      expect(reload).not.toHaveBeenCalled();
    },
  );

  it('forgets the saved language of the previous user (UL-837)', async () => {
    rememberProfileLocale('ru');
    try {
      expect(document.cookie).toContain('profile_locale=ru');
      mockApi(BOB);
      await refreshAccessToken();
      expect(document.cookie).not.toContain('profile_locale');
      expect(document.cookie).toContain('locale=ru');
    } finally {
      document.cookie = 'profile_locale=; Path=/; Max-Age=0';
      document.cookie = 'locale=; Path=/; Max-Age=0';
    }
  });

  it('still ends the session when the browser was signed out meanwhile', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      localStorage.setItem(SIGNED_OUT_FLAG_KEY, 'other-tab-sign-out');
      return Promise.resolve(Response.json({ accessToken: BOB }));
    });

    await expect(refreshAccessToken()).resolves.toBe('rejected');
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('a refresh that is not a switch', () => {
  it.each([
    ['the same user', ADA, tokenOf('ada', 1)],
    ['a new token that cannot be read', ADA, 'opaque-token'],
    ['a previous token that cannot be read', 'opaque-token', BOB],
  ])('keeps the page with %s', async (_name, previous, next) => {
    sessionStore.setState({ accessToken: previous });
    mockApi(next);
    const generation = getSessionGeneration();

    await expect(refreshAccessToken()).resolves.toBe('refreshed');

    expect(sessionStore.getState()).toMatchObject({ accessToken: next, restoreStatus: 'done' });
    expect(getSessionGeneration()).toBe(generation);
    expect(replace).not.toHaveBeenCalled();
  });
});
