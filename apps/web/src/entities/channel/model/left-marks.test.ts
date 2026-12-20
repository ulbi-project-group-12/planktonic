import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListChannelsResponse } from '@app/contracts';
import {
  ApiError,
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
  const server = {
    read: new Map(CHANNELS.map((id) => [id, 10])),
    fail: undefined as ((channelId: string) => Error | undefined) | undefined,
    latency: 100,
    requests: [] as string[],
    senders: new Set<string | undefined>(),
  };
  const marks = createLeftMarks(queryClient, async (channelId, seq) => {
    server.requests.push(`${channelId.slice(-2)}:${seq}`);
    server.senders.add(sessionStore.getState().accessToken);
    await new Promise((resolve) => setTimeout(resolve, server.latency));
    const error = server.fail?.(channelId);
    if (error) throw error;
    server.read.set(channelId, Math.max(server.read.get(channelId) ?? 0, Number(seq)));
    applyChannelRead(queryClient, {
      channelId,
      lastReadSeq: String(server.read.get(channelId)),
      unreadCount: 50 - (server.read.get(channelId) ?? 0),
      mentionCount: 0,
    });
  });
  return { queryClient, server, marks };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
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
    ['a 401 of an unavailable refresh', new ApiError(401, undefined)],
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

  it('does not send what the server has meanwhile', async () => {
    tab.marks.keep(A, '20', offline);
    applyChannelRead(tab.queryClient, { channelId: A, lastReadSeq: '30', unreadCount: 20 });
    await pass(60_000);
    expect(tab.server.requests).toEqual([]);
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
