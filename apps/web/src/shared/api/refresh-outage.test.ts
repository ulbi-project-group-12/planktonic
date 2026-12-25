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
import { endRefreshPause } from './refresh-pause';
import {
  clearSignedOutFlag,
  ensureSessionHandlers,
  restoreSession,
  SIGNED_OUT_FLAG_KEY,
  sessionStore,
  signIn,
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

it('reads only the page of a list that failed, not the whole list', async () => {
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
