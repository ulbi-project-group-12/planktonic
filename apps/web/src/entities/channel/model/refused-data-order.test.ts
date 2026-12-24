import { type Query, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { ApiError, createQueryClient, type AppSocket } from '@/shared/api';
import { subscribeToChannelAccess } from './access-events';

/** A refused read against other reads of the same query, in every order that matters (UL-845). */
const ID = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
const KEYS = {
  channel: `/api/workspaces/t/channels/${ID}`,
  members: `/api/workspaces/t/channels/${ID}/members`,
  project: '/api/workspaces/t/projects/WEB',
  board: '/api/workspaces/t/projects/WEB/board',
  task: '/api/workspaces/t/projects/WEB/tasks/WEB-1',
  standup: '/api/workspaces/t/projects/WEB/standup',
};

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

/** Waits in microtasks, so the next read starts in the same tick; bounded, so a miss cannot hang. */
async function until(done: () => boolean) {
  for (let i = 0; i < 1000 && !done(); i += 1) await Promise.resolve();
  expect(done()).toBe(true);
}

function open(key: string) {
  const queryClient = createQueryClient({ retry: false });
  const listeners = new Map<string, (payload?: unknown) => void>();
  const socket = {
    connected: true,
    on: (event: string, listener: () => void) => {
      listeners.set(event, listener);
    },
    off: () => undefined,
  } as unknown as AppSocket;
  const stop = subscribeToChannelAccess(queryClient, socket);
  let pending: ((status: number) => void)[] = [];
  const observer = new QueryObserver(queryClient, {
    queryKey: [key],
    queryFn: ({ signal }) =>
      new Promise((resolve, reject) => {
        // Reading the signal makes a leaving observer cancel the read, as `fetch` does.
        signal.addEventListener('abort', () => undefined);
        pending.push((status) => {
          if (status === 200) resolve({ v: 'secret' });
          else reject(new ApiError(status, { statusCode: status }));
        });
      }),
  });
  const leave = observer.subscribe(() => undefined);
  const answer = (status: number) => {
    const waiting = pending;
    pending = [];
    for (const reply of waiting) reply(status);
  };
  const query = () => queryClient.getQueryCache().find({ queryKey: [key] })!;
  return { queryClient, listeners, answer, leave, query, stop };
}

describe.each(Object.entries(KEYS))('a refused %s', (_name, key) => {
  it.each(
    [0, 1, 2].flatMap((gap) => [
      [gap, 'a new read'],
      [gap, 'a cancel'],
      [gap, 'the observer leaving'],
    ]),
  )('stays out when a read %i ticks later is ended by %s', async (gap, by) => {
    const page = open(key);
    page.answer(200);
    await flush();
    void page.queryClient.invalidateQueries({ queryKey: [key] });
    await flush();

    page.answer(404);
    await until(() => page.query().state.status === 'error');
    for (let i = 0; i < gap; i += 1) await tick();
    void page.queryClient.refetchQueries({ queryKey: [key] });
    await flush();
    if (by === 'a new read') void page.queryClient.invalidateQueries({ queryKey: [key] });
    else if (by === 'a cancel') await page.queryClient.cancelQueries({ queryKey: [key] });
    else page.leave();
    await flush();
    expect(page.query().state.data).toBeUndefined();

    void page.queryClient.refetchQueries({ queryKey: [key], type: 'all' });
    await flush();
    page.answer(500);
    await flush();
    expect(page.query().state.data).toBeUndefined();
    page.stop();
  });
});

/** Mulberry32: the same walks on every run. */
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One random walk over answers, events and mounts; the steps that showed refused data. */
async function walk(key: string, seed: number): Promise<string | undefined> {
  const next = random(seed);
  const page = open(key);
  const { queryClient, listeners } = page;
  const refused = new WeakSet<Query>();
  const steps: string[] = [];
  let shown: string | undefined;
  queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated') return;
    const query = event.query as Query;
    const { action } = event;
    if (action.type === 'success' && !action.manual) refused.delete(query);
    if (action.type === 'error') {
      const { status } = action.error as unknown as ApiError;
      if (status === 403 || status === 404) refused.add(query);
    }
    if (refused.has(query) && query.state.data !== undefined) shown ??= steps.join(' ');
  });
  page.answer(200);
  await tick();
  let leave = page.leave as (() => void) | undefined;
  const observer = () =>
    new QueryObserver(queryClient, {
      queryKey: [key],
      queryFn: () => new Promise(() => undefined),
      enabled: false,
    });
  const at = { workspaceSlug: 't', channelId: ID, projectKey: 'WEB' };
  const emit = (name: string) => () => {
    listeners.get(name)?.(name === 'channel:removed' ? { channelIds: [ID] } : at);
  };
  const actions: (() => unknown)[] = [
    () => {
      page.answer(404);
    },
    () => {
      page.answer(404);
    },
    () => {
      page.answer(500);
    },
    () => {
      page.answer(200);
    },
    () => void queryClient.invalidateQueries({ queryKey: [key] }),
    () => void queryClient.cancelQueries({ queryKey: [key] }),
    () => {
      leave?.();
      leave = undefined;
    },
    () => {
      leave ??= observer().subscribe(() => undefined);
    },
    emit('channel:removed'),
    emit('channel:changed'),
    emit('project:added'),
    emit('project:removed'),
  ];
  for (let i = 0; i < 16; i += 1) {
    const index = Math.floor(next() * actions.length);
    steps.push(String(index));
    actions[index]?.();
    // Less than a tick or a whole one.
    if (next() < 0.7) for (let k = Math.floor(next() * 8); k > 0; k -= 1) await Promise.resolve();
    else await tick();
  }
  await flush();
  page.stop();
  leave?.();
  return shown && `seed ${String(seed)}: ${shown}`;
}

describe('refused data under random orders', () => {
  // Short on a quiet machine; the limit is for a loaded runner.
  it.each(Object.entries(KEYS))(
    'never comes back for a %s',
    { timeout: 30_000 },
    async (_name, key) => {
      const shown: string[] = [];
      for (let i = 0; i < 60; i += 1) {
        const found = await walk(key, i * 7919 + 1);
        if (found) shown.push(found);
      }
      expect(shown).toEqual([]);
    },
  );
});
