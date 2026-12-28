import { InfiniteQueryObserver, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isAccessRefusal } from './errors';
import {
  apiFetch,
  REQUEST_TIMEOUT_MS,
  SessionRefreshError,
  setAccessTokenProvider,
  setRefreshHandler,
} from './http-client';
import { createQueryClient } from './query-client';
import { endRefreshPause, REFRESH_PAUSE_KEY } from './refresh-pause';
import {
  clearSignedOutFlag,
  COOKIE_USER_KEY,
  ensureSessionHandlers,
  refreshAccessToken,
  restoreSession,
  SIGNED_OUT_FLAG_KEY,
  sessionStore,
  signIn,
  signOut,
} from './session';

/** A token shaped like the api's; `n` tells two tokens of one user apart. */
const tokenOf = (user: string, n: number) =>
  `header.${btoa(JSON.stringify({ sub: user, sid: `session-of-${user}`, n }))}.signature`;
const OLD = tokenOf('ada', 1);
const NEW = tokenOf('ada', 2);
const BOB = tokenOf('bob', 1);

const status = (code: number, headers?: HeadersInit) => () =>
  Promise.resolve(new Response(null, { status: code, headers }));
const granted =
  (accessToken = NEW) =>
  () =>
    Promise.resolve(Response.json({ accessToken }));

/** How the refresh route answers now. */
let refresh: (signal?: AbortSignal | null) => Promise<Response>;
/** Every request but the refreshes: `METHOD url`, with the token it was sent with. */
let sent: { what: string; token: string | null }[];
let refreshes: number;

const accepted = (what: string) => sent.filter((one) => one.what === what && one.token !== OLD);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const outcomeOf = (request: Promise<unknown>) => request.catch((error: unknown) => error);
const write = () => outcomeOf(apiFetch('/api/tasks', { method: 'POST', body: '{}' }));

/** A read a page on screen makes. */
function watch(client = createQueryClient(), url = '/api/tasks') {
  const observer = new QueryObserver(client, { queryKey: [url], queryFn: () => apiFetch(url) });
  observer.subscribe(() => undefined);
  return observer;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  sent = [];
  refreshes = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input as string;
    if (url === '/api/auth/login') return granted(BOB)();
    if (url === '/api/auth/refresh') {
      refreshes += 1;
      return refresh(init?.signal);
    }
    const token = new Headers(init?.headers).get('Authorization')?.replace('Bearer ', '') ?? null;
    sent.push({ what: `${init?.method ?? 'GET'} ${url}`, token });
    return token === OLD ? status(401)() : Promise.resolve(Response.json({ ok: true }));
  });
  ensureSessionHandlers();
  sessionStore.setState({ accessToken: OLD, restoreStatus: 'done', signedOut: false });
});

afterEach(() => {
  sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle', signedOut: false });
  setAccessTokenProvider(undefined);
  setRefreshHandler(undefined);
  clearSignedOutFlag();
  endRefreshPause();
  localStorage.removeItem(COOKIE_USER_KEY);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each<[string, typeof refresh]>([
  ['no network', () => Promise.reject(new TypeError('Failed to fetch'))],
  [
    'no answer in time',
    (signal) =>
      new Promise((_, reject) => {
        signal?.addEventListener('abort', () => {
          reject(signal.reason as Error);
        });
      }),
  ],
  ['a 500', status(500)],
  ['a 503', status(503)],
  ['a 429', status(429)],
  ['a 403 of a proxy', status(403)],
  ['a 404 of the web server while the api is away', status(404)],
  ['a 405 of the web server', status(405)],
])(
  '%s is no refusal: reads come back by themselves, a write is not repeated',
  async (_, answer) => {
    refresh = answer;
    const client = createQueryClient();
    client.setQueryData(['/api/tasks'], 'loaded');
    const read = watch(client);
    void read.refetch();
    const wrote = write();
    await pass(4 * REQUEST_TIMEOUT_MS);

    const { error, data } = read.getCurrentResult();
    expect(error).toBeInstanceOf(SessionRefreshError);
    expect(isAccessRefusal(error)).toBe(false);
    expect(data).toBe('loaded');
    await expect(wrote).resolves.toBeInstanceOf(SessionRefreshError);
    expect(sessionStore.getState().accessToken).toBe(OLD);

    refresh = granted();
    // The refresh without an answer holds its own 120 s first.
    await pass(150_000);

    expect(read.getCurrentResult()).toMatchObject({ isSuccess: true, data: { ok: true } });
    expect(accepted('GET /api/tasks')).toHaveLength(1);
    expect(sent.filter(({ what }) => what === 'POST /api/tasks')).toHaveLength(1);
    // Only now, when the person sends it again.
    await expect(write()).resolves.toEqual({ ok: true });
    expect(accepted('POST /api/tasks')).toHaveLength(1);
  },
);

it('asks once per pause for ten reads in each of three tabs, however long the outage', async () => {
  let tail: Promise<unknown> = Promise.resolve();
  const request = (_: string, operation: () => Promise<unknown>) => {
    const result = tail.then(operation);
    tail = result.catch(() => undefined);
    return result;
  };
  vi.stubGlobal('navigator', { locks: { request }, onLine: true });
  refresh = status(503);
  const tabs = [{ sessionStore, createQueryClient, apiFetch }];
  for (let extra = 0; extra < 2; extra += 1) {
    vi.resetModules();
    const session = await import('./session');
    session.ensureSessionHandlers();
    session.sessionStore.setState({ accessToken: OLD, restoreStatus: 'done' });
    tabs.push({
      ...session,
      ...(await import('./query-client')),
      ...(await import('./http-client')),
    });
  }
  const reads = tabs.flatMap((tab) => {
    const client = tab.createQueryClient();
    return Array.from({ length: 10 }, (_, n) => {
      const observer = new QueryObserver(client, {
        queryKey: [n],
        queryFn: () => tab.apiFetch(`/api/tasks/${String(n)}`),
      });
      observer.subscribe(() => undefined);
      return observer;
    });
  });

  // At 0, 2, 6, 14, 30 s, then every 30 s.
  await pass(1_000);
  expect(refreshes).toBe(1);
  await pass(30_000);
  expect(refreshes).toBe(5);
  await pass(570_000);
  expect(refreshes).toBe(24);
  // The reads themselves were sent once each.
  expect(sent).toHaveLength(30);

  refresh = granted();
  await pass(30_000);
  // Every tab needs a token of its own.
  expect(refreshes).toBe(27);
  expect(reads.every((read) => read.getCurrentResult().isSuccess)).toBe(true);
  for (const tab of tabs.slice(1)) tab.sessionStore.setState({ accessToken: undefined });
});

it('waits as long as Retry-After says', async () => {
  refresh = status(503, { 'Retry-After': '60' });
  await write();
  await pass(59_000);
  expect(refreshes).toBe(1);
  await pass(1_000);
  expect(refreshes).toBe(2);
});

it('waits 5 minutes at most, whatever Retry-After says', async () => {
  refresh = status(503, { 'Retry-After': '3600' });
  watch();
  await pass(299_000);
  expect(refreshes).toBe(1);
  await pass(1_000);
  expect(refreshes).toBe(2);
});

it.each([
  ['a pause no version of this page could write (the clock was moved)', 10 * 60_000],
  ['a pause of an outage long over', -10 * 60_000],
])('does not go by %s', async (_, shift) => {
  const until = Date.now() + shift;
  localStorage.setItem(REFRESH_PAUSE_KEY, JSON.stringify({ until, writeFrom: until, failures: 9 }));
  refresh = status(503);
  watch();
  await pass(1_900);
  expect(refreshes).toBe(1);
  // The first pause again, not the tenth.
  await pass(100);
  expect(refreshes).toBe(2);
});

it('keeps the pause of the tab when the storage cannot be written', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Full', 'QuotaExceededError');
  });
  refresh = status(503);
  const client = createQueryClient();
  watch(client);
  await pass(0);
  watch(client, '/api/channels');
  await pass(1_900);
  expect(refreshes).toBe(1);
});

it('does not read over a value the page has written during the outage', async () => {
  refresh = status(503);
  const client = createQueryClient();
  const read = watch(client);
  await pass(0);
  client.setQueryData(['/api/tasks'], 'typed');
  refresh = granted();
  await pass(2_000);
  expect(sessionStore.getState().accessToken).toBe(NEW);
  expect(read.getCurrentResult().data).toBe('typed');
  expect(accepted('GET /api/tasks')).toEqual([]);
});

it('lets the person send again at once when the outage is over, in the longest pause', async () => {
  refresh = status(503, { 'Retry-After': '300' });
  await write();
  await pass(2_000);
  refresh = granted();
  // What the app sends by itself still waits.
  await outcomeOf(apiFetch('/api/tasks'));
  await outcomeOf(apiFetch('/api/channels/1/read', { method: 'PUT', body: '{}' }));
  expect(refreshes).toBe(1);

  await expect(write()).resolves.toEqual({ ok: true });
  expect(refreshes).toBe(2);
  expect(accepted('POST /api/tasks')).toHaveLength(1);
});

it('asks once per 2 s however often the person presses, and keeps the pause as it was', async () => {
  refresh = status(503);
  watch();
  await pass(6_000);
  // Asked at 0, 2 and 6 s; the next one by itself is due at 14 s.
  expect(refreshes).toBe(3);
  await pass(2_000);
  for (let press = 0; press < 10; press += 1) {
    await expect(write()).resolves.toBeInstanceOf(SessionRefreshError);
    await pass(100);
  }
  expect(refreshes).toBe(4);
  await pass(4_900);
  expect(refreshes).toBe(4);
  await pass(100);
  expect(refreshes).toBe(5);
  // The presses have not made the next pause longer: 16 s after 8 s.
  await pass(16_000);
  expect(refreshes).toBe(6);
  expect(accepted('POST /api/tasks')).toEqual([]);
});

it.each([
  ['10', 10_000],
  ['300', 30_000],
])('a write waits for the Retry-After of %s s of a 429, 30 s at most', async (after, wait) => {
  refresh = status(429, { 'Retry-After': after });
  await write();
  await pass(wait - 100);
  // The timer of the page itself has not asked either.
  await write();
  expect(refreshes).toBe(1);
  refresh = granted();
  await pass(100);
  await expect(write()).resolves.toEqual({ ok: true });
  expect(refreshes).toBe(2);
});

it('a write that joins a refresh waiting for the lock is not held by the pause', async () => {
  refresh = status(503);
  await write();
  await pass(2_000);
  await write();
  const release = holdLock();
  // A pause of the background, over for the person.
  const until = Date.now() + 30_000;
  localStorage.setItem(REFRESH_PAUSE_KEY, JSON.stringify({ until, writeFrom: 0, failures: 5 }));
  const read = outcomeOf(apiFetch('/api/tasks'));
  await pass(0);
  const wrote = write();
  await pass(0);
  refresh = granted();
  release();
  await expect(wrote).resolves.toEqual({ ok: true });
  await expect(read).resolves.toEqual({ ok: true });
});

it('asks at once when the browser is back online', async () => {
  refresh = () => Promise.reject(new TypeError('Failed to fetch'));
  await write();
  refresh = granted();
  window.dispatchEvent(new Event('online'));
  await pass(0);
  expect(sessionStore.getState().accessToken).toBe(NEW);
  await pass(600_000);
  expect(refreshes).toBe(2);
});

it('ends the session when the refresh is refused after an outage (ended, revoked, reused)', async () => {
  refresh = status(503);
  const read = watch();
  await pass(0);
  refresh = status(401);
  await pass(2_000);
  expect(sessionStore.getState()).toMatchObject({ accessToken: undefined, restoreStatus: 'done' });
  await pass(600_000);
  expect(refreshes).toBe(2);
  expect(sent).toHaveLength(1);
  expect(read.getCurrentResult().isError).toBe(true);
});

it('reads only the next page of a list when that is what failed', async () => {
  const pages: number[] = [];
  const observer = new InfiniteQueryObserver(createQueryClient(), {
    queryKey: ['list'],
    initialPageParam: 1,
    getNextPageParam: (_: unknown, all: unknown[]) => all.length + 1,
    queryFn: ({ pageParam }) => {
      pages.push(pageParam);
      return apiFetch(`/api/list/${String(pageParam)}`);
    },
  });
  sessionStore.setState({ accessToken: NEW });
  observer.subscribe(() => undefined);
  await pass(0);
  sessionStore.setState({ accessToken: OLD });
  refresh = status(503);
  void observer.fetchNextPage();
  await pass(0);
  refresh = granted();
  await pass(2_000);

  expect(pages).toEqual([1, 2, 2]);
  expect(observer.getCurrentResult().data?.pages).toHaveLength(2);
});

it('a sign-out in another tab during the outage ends the waiting requests as a refusal', async () => {
  let fail: () => void = () => undefined;
  refresh = () =>
    new Promise((resolve) => {
      fail = () => {
        resolve(new Response(null, { status: 503 }));
      };
    });
  const read = watch();
  const wrote = write();
  await pass(0);
  localStorage.setItem(SIGNED_OUT_FLAG_KEY, 'left');
  window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_FLAG_KEY, newValue: 'left' }));
  fail();

  await expect(wrote).resolves.toMatchObject({ status: 401 });
  await pass(600_000);
  expect(refreshes).toBe(1);
  expect(isAccessRefusal(read.getCurrentResult().error)).toBe(true);
  expect(sent).toHaveLength(2);
});

it.each([
  ['after a sign-out', true],
  ['over the old one', false],
])('sends nothing of the old account when another one signed in here %s', async (_, left) => {
  refresh = status(503);
  watch();
  await write();
  if (left) sessionStore.setState({ accessToken: undefined });
  await signIn({ email: 'bob@example.com', password: 'example-passphrase' });
  expect(sessionStore.getState().accessToken).toBe(BOB);
  await pass(600_000);
  expect(sent.filter(({ token }) => token !== OLD)).toEqual([]);
  expect(refreshes).toBe(1);
});

it('leaves the page when the refresh after the outage belongs to another account', async () => {
  const replace = vi.fn();
  vi.stubGlobal('location', { replace, pathname: '/workspaces/team', protocol: 'http:' });
  refresh = status(503);
  watch();
  await write();
  refresh = granted(BOB);
  await pass(600_000);
  expect(replace).toHaveBeenCalledOnce();
  expect(sessionStore.getState().accessToken).toBeUndefined();
  expect(sent.filter(({ token }) => token !== OLD)).toEqual([]);
});

/** Holds the session lock, as another tab would, until `release()`. */
function holdLock() {
  const free = Promise.withResolvers<undefined>();
  const request = (_: string, operation: () => Promise<unknown>) => free.promise.then(operation);
  vi.stubGlobal('navigator', { locks: { request }, onLine: true });
  return () => {
    free.resolve(undefined);
  };
}

it.each([
  [
    'a sign-out here',
    () => {
      void signOut();
    },
  ],
  [
    'a sign-out in another tab',
    () => {
      localStorage.setItem(SIGNED_OUT_FLAG_KEY, 'left');
    },
  ],
  [
    'a sign-out and a sign-in in another tab',
    () => {
      sessionStore.setState({ accessToken: undefined });
    },
  ],
])('sends no refresh that waited for the lock through %s', async (_, leave) => {
  refresh = status(503);
  await write();
  const release = holdLock();
  await pass(2_000);
  leave();
  release();
  await pass(600_000);
  expect(refreshes).toBe(1);
});

it.each([
  ['the timer', () => pass(2_000)],
  ['a read', () => outcomeOf(apiFetch('/api/tasks'))],
])('%s does not renew the cookie of whoever signed in in another tab', async (_, ask) => {
  const replace = vi.fn();
  vi.stubGlobal('location', { replace, pathname: '/workspaces/team', protocol: 'http:' });
  refresh = status(503);
  await write();
  vi.resetModules();
  const other = await import('./session');
  await other.signIn({ email: 'bob@example.com', password: 'example-passphrase' });
  expect(sessionStore.getState().accessToken).toBe(OLD);

  refresh = granted(BOB);
  await ask();
  await pass(600_000);

  expect(refreshes).toBe(1);
  expect(replace).toHaveBeenCalledOnce();
  expect(sessionStore.getState().accessToken).toBeUndefined();
  expect(other.sessionStore.getState().accessToken).toBe(BOB);
  other.sessionStore.setState({ accessToken: undefined });
});

it('goes on after the same person signed in again in another tab', async () => {
  refresh = status(503);
  await write();
  vi.resetModules();
  const other = await import('./session');
  localStorage.setItem(COOKIE_USER_KEY, 'bob');
  refresh = granted();
  // The other tab renews the cookie of the same user, and says so.
  other.sessionStore.setState({ accessToken: OLD, restoreStatus: 'done' });
  await other.refreshAccessToken('page');
  await pass(600_000);
  expect(refreshes).toBe(3);
  expect(sessionStore.getState().accessToken).toBe(NEW);
  other.sessionStore.setState({ accessToken: undefined });
});

it('trusts no name left behind when the storage could not be written', async () => {
  localStorage.setItem(COOKIE_USER_KEY, 'bob');
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('Full', 'QuotaExceededError');
  });
  refresh = granted(OLD);
  sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle' });
  await restoreSession();
  refresh = granted();
  await expect(outcomeOf(apiFetch('/api/tasks'))).resolves.toEqual({ ok: true });
});

it('a page load that fails does not shorten the wait a 429 asked of the writes', async () => {
  refresh = status(429, { 'Retry-After': '30' });
  await write();
  await pass(5_000);
  refresh = status(503);
  await refreshAccessToken('page');
  expect(refreshes).toBe(2);
  await pass(24_000);
  await write();
  expect(refreshes).toBe(2);
});

it('restores the session of a page that was loaded during the outage', async () => {
  sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle' });
  refresh = status(503);
  await restoreSession();
  expect(sessionStore.getState().restoreStatus).toBe('error');
  // The retry button does not wait for the pause.
  await restoreSession();
  expect(refreshes).toBe(2);

  refresh = granted();
  await pass(4_000);
  expect(sessionStore.getState()).toMatchObject({ accessToken: NEW, restoreStatus: 'done' });
});

it('asks no more once the retry button has restored the session', async () => {
  sessionStore.setState({ accessToken: undefined, restoreStatus: 'idle' });
  refresh = status(503);
  await restoreSession();
  refresh = granted();
  await restoreSession();
  await pass(600_000);
  expect(refreshes).toBe(2);
});
