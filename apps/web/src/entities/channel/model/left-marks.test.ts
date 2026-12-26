import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListChannelsResponse } from '@app/contracts';
import {
  ApiError,
  SessionRefreshError,
  createQueryClient,
  getChannelListQueryKey,
  getSocket,
  sessionStore,
} from '@/shared/api';
import { createLeftMarks } from './left-marks';
import { applyChannelRead, findChannelUnread } from './unread-cache';

const session = vi.hoisted(() => ({ generation: 1 }));
vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getSessionGeneration: () => session.generation,
}));

const CHANNELS = ['c1', 'c2', 'c3'].map((end) => `019a8f00-0000-7000-8000-0000000000${end}`);
const [A = '', B = ''] = CHANNELS;
const offline = new TypeError('Failed to fetch');

/** A server with the pointers of two users, and the lists of whoever is signed in. */
function open() {
  const queryClient = createQueryClient();
  const load = () =>
    queryClient.setQueryData<ListChannelsResponse>(
      getChannelListQueryKey('team', 'WEB'),
      CHANNELS.map((id) => ({
        id,
        name: id,
        description: '',
        type: 'PUBLIC',
        archivedAt: null,
        lastReadSeq: '10',
        unreadCount: 40,
        mentionCount: 0,
      })),
    );
  load();
  const server = {
    read: new Map(CHANNELS.map((id) => [id, 10])),
    fail: undefined as ((channelId: string) => Error | undefined) | undefined,
    latency: 100,
    requests: [] as string[],
    sentAt: [] as number[],
    senders: new Set<string | undefined>(),
    aborted: 0,
    /** What went out while the page was going away. */
    farewells: [] as string[],
    /** An attempt of the current session has the answer that the mark is refused for good. */
    onRefused: undefined as ((channelId: string, seq: number) => void) | undefined,
  };
  const marks = createLeftMarks(
    queryClient,
    async (channelId, seq, signal) => {
      signal.addEventListener('abort', () => {
        server.aborted += 1;
      });
      server.requests.push(`${channelId.slice(-2)}:${seq}`);
      const sender = sessionStore.getState().accessToken;
      server.senders.add(sender);
      server.sentAt.push(Date.now());
      await new Promise((resolve) => setTimeout(resolve, server.latency));
      const error = server.fail?.(channelId);
      const isCurrent = sessionStore.getState().accessToken === sender && !signal.aborted;
      if (isCurrent && error instanceof ApiError && error.status === 403) {
        server.onRefused?.(channelId, Number(seq));
      }
      if (error) throw error;
      // Stored for whoever sent it: it says nothing of the next user's pointer (`markRead`).
      if (sessionStore.getState().accessToken !== sender) return;
      server.read.set(channelId, Math.max(server.read.get(channelId) ?? 0, Number(seq)));
      applyChannelRead(queryClient, {
        channelId,
        lastReadSeq: String(server.read.get(channelId)),
        unreadCount: 50 - (server.read.get(channelId) ?? 0),
        mentionCount: 0,
      });
    },
    (channelId, seq) => {
      server.farewells.push(`${channelId.slice(-2)}:${seq}`);
      return Promise.reject(offline);
    },
  );
  /** Another user signs in, who has read nothing here yet. */
  const switchUser = (name: string) => {
    session.generation += 1;
    sessionStore.setState({ accessToken: name });
    for (const id of CHANNELS) server.read.set(id, 10);
    load();
  };
  return { queryClient, server, marks, switchUser };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const closePage = () => window.dispatchEvent(new PageTransitionEvent('pagehide'));
const connect = () => {
  for (const listener of getSocket().listeners('connect')) listener();
};

describe('marks left unsent by a closed channel (UL-808)', () => {
  let tab: ReturnType<typeof open>;
  beforeEach(() => {
    vi.useFakeTimers();
    session.generation += 1;
    sessionStore.setState({ accessToken: 'reader' });
    tab = open();
  });
  afterEach(() => {
    sessionStore.setState({ accessToken: undefined });
    vi.useRealTimers();
  });

  it.each([
    ['a lost connection', offline],
    ['a 503', new ApiError(503, undefined)],
    ['a 429', new ApiError(429, undefined)],
    ['an unavailable refresh', new SessionRefreshError()],
  ])('after %s the mark goes out later, exactly as it was read', async (_name, error) => {
    const listeners = getSocket().listeners('connect').length;
    tab.server.fail = () => error;
    tab.marks.keep(A, '20', error);
    await pass(100_000);
    expect(tab.server.read.get(A)).toBe(10);
    tab.server.fail = undefined;
    await pass(31_000);
    expect(tab.server.read.get(A)).toBe(20);
    expect(findChannelUnread(tab.queryClient, A)).toMatchObject({ unreadCount: 30 });
    tab.server.requests.length = 0;
    await pass(600_000);
    expect(tab.server.requests).toEqual([]);
    expect(getSocket().listeners('connect')).toHaveLength(listeners);
  });

  it.each([400, 403, 404])('a mark refused with %i is not repeated', async (status) => {
    tab.marks.keep(A, '20', new ApiError(status, undefined));
    await pass(600_000);
    expect(tab.server.requests).toEqual([]);

    tab.server.fail = () => new ApiError(status, undefined);
    tab.marks.keep(A, '20', offline);
    await pass(600_000);
    expect(tab.server.requests).toEqual(['c1:20']);
  });

  it('keeps only the furthest mark of a channel, also one that comes during an attempt', async () => {
    tab.marks.keep(A, '20', offline);
    tab.marks.keep(A.toUpperCase(), '18', offline);
    await pass(2_050);
    expect(tab.server.requests).toEqual(['c1:20']);
    tab.marks.keep(A, '25', offline);
    await pass(10_000);
    expect(tab.server.requests).toEqual(['c1:20', 'c1:25']);
    expect(tab.server.read.get(A)).toBe(25);
  });

  it('pauses 2, 4, 8, 16 and then 30 s, and starts over with a new connection', async () => {
    tab.server.latency = 0;
    tab.server.fail = () => offline;
    const { sentAt } = tab.server;
    const pausesFrom = (start: number) =>
      sentAt.map((at, index) => Math.round((at - (sentAt[index - 1] ?? start)) / 1_000));
    const failedAt = Date.now();
    tab.marks.keep(A, '20', offline);
    await pass(95_000);
    expect(pausesFrom(failedAt)).toEqual([2, 4, 8, 16, 30, 30]);
    sentAt.length = 0;
    const connectedAt = Date.now();
    connect();
    await pass(10_000);
    expect(pausesFrom(connectedAt)).toEqual([0, 2, 4]);
  });

  it.each([403, undefined])(
    'the late answer (%s) of an old session leaves the mark of the next one alone',
    async (status) => {
      tab.server.latency = 5_000;
      tab.server.fail = () => (status === undefined ? undefined : new ApiError(status, undefined));
      tab.marks.keep(A, '20', offline);
      await pass(2_050);
      tab.switchUser('other user');
      tab.marks.keep(A, '20', offline);
      // The old answer comes; the attempt of the new session is its own.
      await pass(5_000);
      tab.server.fail = undefined;
      expect(tab.server.requests).toEqual(['c1:20']);
      await pass(60_000);
      expect(tab.server.requests).toEqual(['c1:20', 'c1:20']);
      expect(tab.server.read.get(A)).toBe(20);
    },
  );

  it('a request without an answer does not hold the others for ever', async () => {
    tab.server.latency = 1_000_000_000;
    tab.marks.keep(A, '20', offline);
    tab.marks.keep(B, '21', offline);
    await pass(2_050);
    expect(tab.server.requests).toEqual(['c1:20']);
    tab.server.latency = 100;
    await pass(30_000);
    expect(tab.server.aborted).toBe(1);
    expect([tab.server.read.get(A), tab.server.read.get(B)]).toEqual([20, 21]);
  });

  it.each(Array.from({ length: 40 }, (_, seed) => seed + 1))(
    'every mark of the last session arrives, and none under another name, seed %i',
    async (seed) => {
      let state = seed;
      const random = () => (state = (state * 16_807) % 2_147_483_647) / 2_147_483_647;
      const faults = [undefined, offline, 403, 503, 401];
      const kept = new Map<string, number>();
      tab.server.onRefused = (id, seq) => {
        if (kept.get(id) === seq) kept.delete(id);
      };
      for (let step = 0; step < 80; step += 1) {
        const id = CHANNELS[Math.floor(random() * 3)] ?? '';
        const dice = random();
        if (dice < 0.5) {
          const seq = 11 + Math.floor(random() * 30);
          tab.marks.keep(id, String(seq), offline);
          kept.set(id, Math.max(kept.get(id) ?? 0, seq));
        } else if (dice < 0.65) {
          const fault = faults[Math.floor(random() * faults.length)];
          const error = typeof fault === 'number' ? new ApiError(fault, undefined) : fault;
          tab.server.fail = () => error;
        } else if (dice < 0.75) {
          tab.switchUser(`user ${String(step)}`);
          kept.clear();
        } else if (dice < 0.85) connect();
        else tab.server.latency = [0, 100, 5_000, 60_000][Math.floor(random() * 4)] ?? 0;
        await pass(random() * 4_000);
      }
      tab.server.fail = undefined;
      tab.server.latency = 100;
      tab.server.requests.length = 0;
      await pass(120_000);
      expect(tab.server.requests.length).toBeLessThanOrEqual(6);
      for (const [channelId, seq] of kept) {
        expect(tab.server.read.get(channelId)).toBeGreaterThanOrEqual(seq);
      }
      tab.server.requests.length = 0;
      await pass(600_000);
      expect(tab.server.requests).toEqual([]);
    },
  );

  it('does not send what the server has meanwhile', async () => {
    tab.marks.keep(A, '20', offline);
    applyChannelRead(tab.queryClient, { channelId: A, lastReadSeq: '30', unreadCount: 20 });
    await pass(60_000);
    expect(tab.server.requests).toEqual([]);
  });

  it('goes out when the page is closed, also from the middle of an attempt (UL-837)', async () => {
    tab.server.latency = 5_000;
    tab.marks.keep(A, '20', offline);
    tab.marks.keep(B, '21', offline);
    tab.marks.keep(A, '25', offline);
    await pass(2_050);
    expect(tab.server.requests).toEqual(['c1:25']);
    closePage();
    expect(tab.server.farewells.sort()).toEqual(['c1:25', 'c2:21']);
    // The page came back from the browser's cache: nobody has confirmed the marks yet.
    await pass(60_000);
    expect([tab.server.read.get(A), tab.server.read.get(B)]).toEqual([25, 21]);
    tab.server.farewells.length = 0;
    closePage();
    expect(tab.server.farewells).toEqual([]);
  });

  it('is not sent with the closing page when the server has it already (UL-837)', () => {
    tab.marks.keep(A, '20', offline);
    applyChannelRead(tab.queryClient, { channelId: A, lastReadSeq: '30', unreadCount: 20 });
    closePage();
    expect(tab.server.farewells).toEqual([]);
  });

  it.each([
    ['a sign-out', undefined, 0],
    ['a switch to another account', 'other user', 1],
  ])('is not sent with the closing page after %s (UL-837)', (_name, token, step) => {
    tab.marks.keep(A, '20', offline);
    session.generation += step;
    sessionStore.setState({ accessToken: token });
    closePage();
    expect(tab.server.farewells).toEqual([]);
  });

  it('costs one request per pause, however many channels were left and how often', async () => {
    tab.server.fail = () => offline;
    for (let visit = 0; visit < 600; visit += 1) {
      tab.marks.keep(CHANNELS[visit % 3] ?? '', String(11 + Math.floor(visit / 60)), offline);
      await pass(1_000);
    }
    expect(tab.server.requests.length).toBeGreaterThan(15);
    expect(tab.server.requests.length).toBeLessThanOrEqual(24);
    tab.server.fail = undefined;
    connect();
    await pass(1_000);
    expect([...tab.server.read.values()]).toEqual([20, 20, 20]);
  });

  it('one channel that always fails does not hold up the others', async () => {
    tab.server.fail = (channelId) => (channelId === A ? new ApiError(500, undefined) : undefined);
    tab.marks.keep(A, '20', offline);
    tab.marks.keep(B, '21', offline);
    await pass(10_000);
    expect(tab.server.read.get(B)).toBe(21);
  });

  it.each([
    ['a sign-out', undefined, 0],
    ['a switch to another account', 'other user', 1],
  ])('sends nothing after %s, also from the middle of an attempt', async (_name, token, step) => {
    const leave = () => {
      session.generation += step;
      sessionStore.setState({ accessToken: token });
    };
    tab.marks.keep(A, '20', offline);
    tab.marks.keep(B, '21', offline);
    await pass(2_050);
    expect(tab.server.requests).toEqual(['c1:20']);
    leave();
    // The next session leaves a mark of its own behind.
    tab.marks.keep(CHANNELS[2] ?? '', '12', offline);
    await pass(600_000);
    connect();
    await pass(1_000);
    expect(tab.server.read.get(B)).toBe(10);
    expect(tab.server.requests).toEqual(step ? ['c1:20', 'c3:12'] : ['c1:20']);
  });
});
