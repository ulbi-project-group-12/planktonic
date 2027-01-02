import { onlineManager, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ListChannelsResponse,
  MENTION_NEW_EVENT,
  MESSAGE_NEW_EVENT,
  READ_UPDATED_EVENT,
} from '@app/contracts';
import {
  ApiError,
  type AppSocket,
  createQueryClient,
  getAuthMeQueryKey,
  getChannelListQueryKey,
  sessionStore,
} from '@/shared/api';
import { provenChannelEnd } from './unread-cache';
import { subscribeToUnread } from './unread-events';

const ME = '019a8f00-0000-7000-8000-000000000001';
const PEER = '019a8f00-0000-7000-8000-000000000004';
const CHANNELS = ['019a8f00-0000-7000-8000-0000000000e1', '019a8f00-0000-7000-8000-0000000000e2'];
const LATENCY_MS = 100;
const PULL_REQUEST = {
  number: 12,
  title: 'Add the launch checklist',
  url: 'https://github.com/acme/web/pull/12',
  authorLogin: 'octocat',
  state: 'OPEN' as const,
  ciState: null,
  reviewState: null,
  reviewRequested: 0,
};

const apiError = (status: number) => () => new ApiError(status, undefined);

/**
 * A server with the truth, and one tab with the real query client, its list mounted as the sidebar
 * has it. Both channels start read to the end, at 50.
 */
function open() {
  const queryClient = createQueryClient();
  queryClient.setQueryDefaults(getAuthMeQueryKey(), { gcTime: Infinity });
  queryClient.setQueryData(getAuthMeQueryKey(), { id: ME });
  const handlers = new Map<string, (payload: unknown) => void>();
  const socket = {
    on: (event: string, handler: (payload: unknown) => void) => handlers.set(event, handler),
    off: (event: string) => handlers.delete(event),
  } as unknown as Pick<AppSocket, 'on' | 'off'>;
  let unsubscribe = subscribeToUnread(queryClient, socket);

  const server = {
    channels: CHANNELS.map((id) => ({ id, last: 50, read: 50, own: new Set<number>() })),
    fail: undefined as (() => Error) | undefined,
    loads: 0,
    starts: [] as number[],
    answers: 0,
    latency: LATENCY_MS,
    mentions: 0,
  };
  const at = (index: number) => {
    const channel = server.channels[index];
    if (!channel) throw new Error('no such channel');
    return channel;
  };
  const truth = (index = 0) => {
    const { last, read, own } = at(index);
    return last - read - [...own].filter((seq) => seq > read).length;
  };
  const answer = () =>
    server.channels.map(({ id, read }, index) => ({
      id,
      name: id,
      description: '',
      type: 'PUBLIC' as const,
      archivedAt: null,
      lastReadSeq: String(read),
      unreadCount: truth(index),
      mentionCount: index === 0 ? server.mentions : 0,
    }));
  const queryKey = getChannelListQueryKey('team', 'WEB');
  const observer = new QueryObserver<ListChannelsResponse>(queryClient, {
    queryKey,
    queryFn: async () => {
      server.loads += 1;
      server.starts.push(Date.now());
      // The server reads its database halfway through the request.
      const { latency } = server;
      await new Promise((resolve) => setTimeout(resolve, latency / 2));
      if (server.fail) throw server.fail();
      const counted = answer();
      await new Promise((resolve) => setTimeout(resolve, latency / 2));
      server.answers += 1;
      return counted;
    },
  });
  let stopObserving = observer.subscribe(() => undefined);

  const deliver = (seq: number, { index = 0, own = false, isPullRequest = false } = {}) => {
    handlers.get(MESSAGE_NEW_EVENT)?.({
      message: {
        id: '019a8f00-0000-7000-8000-0000000000f1',
        seq: String(seq),
        channelId: at(index).id,
        // A pull request message is signed by a stand-in (UL-330): here by this user.
        authorId: own || isPullRequest ? ME : PEER,
        clientMsgId: '019a8f00-0000-7000-8000-0000000000f2',
        body: 'hi',
        createdAt: '2026-12-10T10:00:00.000Z',
        version: 1,
        editedAt: null,
        deletedAt: null,
        deletedByModerator: false,
        ...(isPullRequest && { pullRequest: PULL_REQUEST }),
      },
    });
  };
  return {
    queryClient,
    server,
    truth,
    deliver,
    emit: (event: string, payload: unknown) => handlers.get(event)?.(payload),
    /** Messages of others the server has and this tab hears nothing of. */
    miss: (count: number, index = 0) => {
      at(index).last += count;
    },
    /** The user's own messages, sent from another device and not heard of here. */
    missOwn: (count: number, index = 0) => {
      for (let sent = 0; sent < count; sent += 1) at(index).own.add((at(index).last += 1));
    },
    send: (index = 0) => {
      deliver((at(index).last += 1), { index });
    },
    /** What the catch-up after a reconnect does with the lists. */
    reconnect: () => {
      void queryClient.invalidateQueries({ queryKey });
    },
    count: (index = 0) =>
      queryClient.getQueryData<ListChannelsResponse>(queryKey)?.[index]?.unreadCount,
    lastRead: () => queryClient.getQueryData<ListChannelsResponse>(queryKey)?.[0]?.lastReadSeq,
    mentions: () => queryClient.getQueryData<ListChannelsResponse>(queryKey)?.[0]?.mentionCount,
    state: () => queryClient.getQueryState(queryKey),
    hide: () => {
      stopObserving();
    },
    show: () => {
      stopObserving = observer.subscribe(() => undefined);
    },
    unsubscribe: () => {
      unsubscribe();
    },
    resubscribe: () => {
      unsubscribe = subscribeToUnread(queryClient, socket);
    },
    close: () => {
      stopObserving();
      unsubscribe();
      queryClient.clear();
    },
  };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A second list on the page. */
function observeOther(tab: ReturnType<typeof open>, queryFn: () => Promise<ListChannelsResponse>) {
  const queryKey = getChannelListQueryKey('team', 'MOBILE');
  return new QueryObserver(tab.queryClient, { queryKey, queryFn }).subscribe(() => undefined);
}

describe('unread lists that lost a load or an event (UL-800)', () => {
  let tab: ReturnType<typeof open>;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    tab = open();
    await pass(60_000);
    expect(tab.count()).toBe(0);
    tab.server.loads = 0;
  });
  afterEach(() => {
    tab.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const failures = [
    ['400', apiError(400)],
    ['429', apiError(429)],
    ['503', apiError(503)],
    ['network', () => new TypeError('Failed to fetch')],
  ] as const;
  const table = failures.flatMap(([name, fail]) =>
    [0, 1, 5].flatMap((live) => [500, 6_000].map((after) => [name, live, after, fail] as const)),
  );

  it.each(table)(
    'a reload that failed with %s, then %i live messages after %i ms: counts all of them',
    async (_name, live, after, fail) => {
      tab.miss(20);
      tab.server.fail = fail;
      tab.reconnect();
      await pass(after);
      for (let sent = 0; sent < live; sent += 1) {
        tab.send();
        // Not the few that came after the failure, but everything above the pointer.
        expect(tab.count()).toBe(tab.truth());
        await pass(300);
      }
      tab.server.fail = undefined;
      // The server works again: nobody clicks, focuses or reconnects anything.
      await pass(70_000);
      expect(tab.count()).toBe(20 + live);
      expect(tab.state()).toMatchObject({ status: 'success', isInvalidated: false });
    },
  );

  it('repeats a failed load with a growing pause, up to a minute', async () => {
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(1_000);
    expect(tab.server.loads).toBe(1);
    const starts: number[] = [];
    for (let second = 0; second < 300; second += 1) {
      const before = tab.server.loads;
      await pass(1_000);
      if (tab.server.loads > before) starts.push(second);
    }
    const pauses = starts.slice(1).map((start, index) => start - (starts[index] ?? 0));
    expect(pauses.slice(0, 4)).toEqual([10, 20, 40, 60]);
    expect(Math.max(...pauses)).toBeLessThanOrEqual(61);
  });

  it('starts with the short pause again after a load that succeeded', async () => {
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(200_000);
    tab.server.fail = undefined;
    await pass(70_000);
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(1_000);
    tab.server.loads = 0;
    await pass(5_000);
    expect(tab.server.loads).toBe(1);
  });

  it('stays due for a load after a live event was written into it', async () => {
    tab.miss(20);
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(500);
    tab.send();
    expect(tab.state()?.isInvalidated).toBe(true);
  });

  it('loads a failed list nobody shows only when it is shown again', async () => {
    tab.miss(20);
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(500);
    tab.hide();
    tab.send();
    tab.server.fail = undefined;
    tab.server.loads = 0;
    await pass(120_000);
    expect(tab.server.loads).toBe(0);
    tab.show();
    await pass(1_000);
    expect(tab.count()).toBe(21);
  });

  it('repeats the load when a later attempt was cancelled', async () => {
    tab.miss(20);
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(1_000);
    tab.reconnect();
    void tab.queryClient.cancelQueries();
    tab.server.fail = undefined;
    await pass(15_000);
    expect(tab.count()).toBe(20);
  });

  it('repeats a 401 a few times only, also while messages arrive', async () => {
    tab.server.fail = apiError(401);
    tab.reconnect();
    await pass(1_000);
    for (let sent = 0; sent < 60; sent += 1) {
      tab.send();
      await pass(10_000);
    }
    expect(tab.server.loads).toBe(6);
    // The next connection loads the list.
    tab.server.fail = undefined;
    tab.reconnect();
    await pass(1_000);
    expect(tab.count()).toBe(60);
    expect(tab.state()?.isInvalidated).toBe(false);
  });

  it('gives a 401 its own attempts after minutes of another error, and no more than those', async () => {
    tab.miss(20);
    tab.server.fail = apiError(503);
    tab.reconnect();
    await pass(400_000);
    tab.server.fail = apiError(401);
    await pass(70_000);
    // The first 401 is repeated by itself, without a new token, a focus or a reconnect.
    tab.server.fail = undefined;
    await pass(70_000);
    expect(tab.count()).toBe(20);

    tab.server.fail = apiError(503);
    tab.reconnect();
    await pass(400_000);
    tab.server.fail = apiError(401);
    tab.server.loads = 0;
    await pass(3_600_000);
    expect(tab.server.loads).toBe(6);
  });

  it('recovers from a 401 of a token refresh that was unavailable for a minute', async () => {
    tab.miss(20);
    tab.server.fail = apiError(401);
    tab.reconnect();
    await pass(60_000);
    tab.server.fail = undefined;
    await pass(60_000);
    expect(tab.count()).toBe(20);
  });

  it('loads nothing after the sign-out', async () => {
    tab.server.fail = apiError(503);
    tab.reconnect();
    await pass(4_000);
    tab.unsubscribe();
    tab.server.loads = 0;
    await pass(600_000);
    expect(tab.server.loads).toBe(0);
  });

  it('takes over a list that had failed before the subscription', async () => {
    tab.unsubscribe();
    tab.miss(3);
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(1_000);
    const stop = subscribeToUnread(tab.queryClient, { on: vi.fn(), off: vi.fn() } as never);
    tab.server.fail = undefined;
    await pass(6_000);
    expect(tab.count()).toBe(3);
    stop();
  });

  it('counts a message whose event was lost once the next one skips its seq', async () => {
    tab.send();
    tab.miss(1);
    tab.send();
    expect(tab.count()).toBe(3);
    await pass(6_000);
    expect(tab.server.loads).toBe(1);
    expect(tab.count()).toBe(3);
  });

  it('asks the server when the first event of a channel skips a seq', async () => {
    tab.miss(1);
    tab.send();
    await pass(6_000);
    expect(tab.server.loads).toBe(1);
    expect(tab.count()).toBe(2);
  });

  it('a skipped seq that was the own message of another device does not stay counted', async () => {
    tab.send();
    tab.missOwn(1);
    tab.send();
    await pass(6_000);
    expect(tab.count()).toBe(2);
    // One question per gap: the own message above the pointer raises no new one.
    tab.server.loads = 0;
    await pass(60_000);
    for (let sent = 0; sent < 60; sent += 1) {
      tab.send();
      await pass(10_000);
    }
    expect(tab.count()).toBe(62);
    expect(tab.server.loads).toBeLessThanOrEqual(1);
  });

  it.each([
    ['after a reconnect that loaded the list', true],
    ['after one lost event', false],
  ])(
    'own messages written elsewhere before a live own one are not unread %s',
    async (_n, again) => {
      tab.send();
      await pass(20_000);
      tab.missOwn(again ? 8 : 1);
      if (again) tab.reconnect();
      await pass(40_000);
      expect(tab.count()).toBe(1);
      tab.missOwn(1);
      tab.server.loads = 0;
      tab.deliver(tab.server.channels[0]?.last ?? 0, { own: true });
      // Not for a moment: the server is asked at once instead.
      expect(tab.count()).toBe(1);
      await pass(1_000);
      expect(tab.server.loads).toBe(1);
      expect(tab.count()).toBe(1);
      await pass(600_000);
      // And the check of the calm channel (UL-796).
      expect(tab.server.loads).toBe(2);
    },
  );

  it('finds a foreign message lost before a live own one at once', async () => {
    tab.send();
    await pass(20_000);
    tab.miss(1);
    tab.missOwn(1);
    tab.deliver(53, { own: true });
    await pass(1_000);
    expect(tab.count()).toBe(2);
  });

  it('counts the gap before an own message while the list fails to load', async () => {
    tab.send();
    tab.miss(20);
    tab.server.fail = apiError(503);
    tab.reconnect();
    await pass(20_000);
    tab.missOwn(1);
    tab.deliver(72, { own: true });
    expect(tab.count()).toBe(21);
  });

  it('counts that gap also when a foreign message came during the next attempt', async () => {
    tab.send();
    await pass(1_000);
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(1_000);
    tab.server.latency = 8_000;
    await pass(5_000);
    expect(tab.state()?.fetchStatus).toBe('fetching');
    tab.send();
    tab.miss(3);
    tab.missOwn(1);
    tab.deliver(56, { own: true });
    expect(tab.count()).toBe(5);
    expect(tab.count()).toBe(tab.truth());
  });

  it.each(['before the retry', 'during the retry', 'never'])(
    'loads once more when the retry answers without the gap before an own message, foreign message %s',
    async (foreign) => {
      tab.send();
      await pass(40_000);
      tab.server.fail = apiError(429);
      tab.reconnect();
      await pass(1_000);
      if (foreign === 'before the retry') tab.send();
      tab.server.fail = undefined;
      tab.server.latency = 2_000;
      tab.server.loads = 0;
      // The retry starts 5 s after the failure; the server has counted 1 s later.
      await pass(5_500);
      expect(tab.server.loads).toBe(1);
      if (foreign === 'during the retry') tab.send();
      tab.miss(1);
      tab.missOwn(1);
      tab.deliver(tab.server.channels[0]?.last ?? 0, { own: true });
      expect(tab.count()).toBe(tab.truth());
      expect(tab.server.loads).toBe(1);
      tab.server.latency = LATENCY_MS;
      await pass(2_000);
      expect(tab.count()).toBe(tab.truth());
      expect(tab.server.loads).toBe(2);
      await pass(120_000);
      expect(tab.count()).toBe(tab.truth());
      // And the check of the calm channel (UL-796).
      expect(tab.server.loads).toBe(3);
    },
  );

  it('asks nothing for the gap before an own message while the list waits for its retry', async () => {
    tab.send();
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(1_000);
    tab.send();
    tab.server.loads = 0;
    tab.miss(1);
    tab.missOwn(1);
    tab.deliver(54, { own: true });
    expect(tab.count()).toBe(3);
    await pass(3_000);
    expect(tab.server.loads).toBe(0);
    await pass(2_000);
    expect(tab.server.loads).toBe(1);
  });

  it('loads nothing for own messages without a gap', async () => {
    tab.send();
    await pass(20_000);
    for (let seq = 52; seq < 62; seq += 1) {
      tab.missOwn(1);
      tab.deliver(seq, { own: true });
      await pass(1_000);
    }
    await pass(20_000);
    expect(tab.server.loads).toBe(0);
    expect(tab.count()).toBe(1);
  });

  it('counts the gap before an own message with the next foreign one, until the list answers', async () => {
    tab.send();
    await pass(20_000);
    tab.miss(2);
    tab.missOwn(1);
    tab.deliver(54, { own: true });
    tab.send();
    expect(tab.count()).toBe(4);
    await pass(10_000);
    expect(tab.count()).toBe(4);
  });

  it('proves the end of a channel by what the server answered, not by the count shown', async () => {
    const end = () => provenChannelEnd(tab.queryClient, CHANNELS[0] ?? '');
    tab.miss(3);
    tab.reconnect();
    await pass(1_000);
    expect(end()).toBe(53n);
    // The load is answered before 54, which the tab then adds by itself.
    tab.miss(2);
    expect(end()).toBe(53n);
    tab.reconnect();
    await pass(1_000);
    expect(end()).toBe(55n);
    tab.send();
    expect(end()).toBe(56n);
    // Also after an edit of the count: the next answer still moves the end.
    tab.miss(3);
    tab.reconnect();
    await pass(1_000);
    expect(end()).toBe(59n);
  });

  it('takes back a skipped seq when its event turns out to be an own message', () => {
    tab.send();
    tab.missOwn(1);
    tab.send();
    expect(tab.count()).toBe(3);
    tab.deliver(52, { own: true });
    expect(tab.count()).toBe(2);
  });

  it('does not count events twice that arrive out of order', () => {
    tab.send();
    tab.miss(2);
    tab.deliver(53);
    expect(tab.count()).toBe(3);
    tab.deliver(52);
    tab.deliver(52);
    expect(tab.count()).toBe(3);
  });

  it.each([500, 2_500, 20_000])(
    'does not count a message twice whose event comes %i ms after the list that had it',
    async (late) => {
      tab.miss(1);
      tab.reconnect();
      await pass(LATENCY_MS + late);
      expect(tab.count()).toBe(1);
      tab.deliver(51);
      expect(tab.count()).toBe(1);
    },
  );

  it('settles such a message also behind own messages this tab does not know', async () => {
    tab.miss(1);
    tab.missOwn(3);
    tab.miss(1);
    tab.reconnect();
    await pass(LATENCY_MS + 10_000);
    expect(tab.count()).toBe(2);
    tab.deliver(55);
    await pass(70_000);
    expect(tab.count()).toBe(2);
  });

  it('keeps a message that arrives while the list loads, and checks it with one later load', async () => {
    tab.miss(3);
    tab.reconnect();
    await pass(LATENCY_MS * 0.75);
    tab.send();
    await pass(LATENCY_MS);
    expect(tab.count()).toBe(4);
    expect(tab.server.loads).toBe(1);
    // Before the check of a calm channel, which would hide a missing doubt.
    await pass(15_000);
    expect(tab.count()).toBe(4);
    expect(tab.server.loads).toBe(2);
  });

  it('adds no own message that arrives while the list loads, nor the gap before it', async () => {
    // 51 is the user's own too, but unknown here.
    tab.missOwn(1, 1);
    tab.send(0);
    tab.reconnect();
    await pass(LATENCY_MS * 0.75);
    tab.missOwn(1, 1);
    tab.deliver(52, { index: 1, own: true });
    tab.missOwn(2, 0);
    tab.deliver(53, { index: 0, own: true });
    // The first answer is there, the load the own messages asked for is not.
    await pass(LATENCY_MS * 0.5);
    expect(tab.server.answers).toBe(2);
    expect(tab.count(0)).toBe(1);
    expect(tab.count(1)).toBe(0);
  });

  it('counts a message once after a read when it was known before the list and skipped after it', async () => {
    tab.send();
    tab.miss(2);
    tab.deliver(53);
    tab.reconnect();
    await pass(LATENCY_MS * 0.75);
    // Late, during the load: older than the newest event before it.
    tab.deliver(52);
    await pass(LATENCY_MS);
    tab.send();
    expect(tab.count()).toBe(4);
    // The server counted before 54 existed.
    const read = { channelId: CHANNELS[0], lastReadSeq: '52', unreadCount: 1, mentionCount: 0 };
    tab.emit(READ_UPDATED_EVENT, read);
    expect(tab.count()).toBe(2);
  });

  it('checks a count raised soon after a load that came before the subscription', async () => {
    tab.unsubscribe();
    tab.missOwn(1);
    tab.miss(1);
    tab.reconnect();
    await pass(1_000);
    expect(tab.count()).toBe(1);
    tab.resubscribe();
    // The list had counted it: only a load can tell, because the own 51 is not known here.
    tab.deliver(52);
    expect(tab.count()).toBe(2);
    // Before the check of a calm channel, which would hide a missing doubt.
    await pass(15_000);
    expect(tab.count()).toBe(1);
  });

  const mentionOf = (seq: number) => ({
    channelId: CHANNELS[0],
    messageId: '019a8f00-0000-7000-8000-0000000000f3',
    seq: String(seq),
    authorId: PEER,
    kind: 'USER',
  });

  it('keeps a mention that arrives while the list loads, and loads the list once more', async () => {
    tab.reconnect();
    await pass(LATENCY_MS * 0.75);
    tab.send();
    tab.server.mentions = 1;
    tab.emit(MENTION_NEW_EVENT, mentionOf(51));
    expect(tab.server.loads).toBe(1);
    // The first answer was counted before the mention.
    await pass(LATENCY_MS * 0.5);
    expect(tab.mentions()).toBe(1);
    expect(tab.server.loads).toBe(2);
    await pass(60_000);
    expect(tab.mentions()).toBe(1);
    // And the check of the calm channel (UL-796).
    expect(tab.server.loads).toBe(3);
  });

  it('checks a late message counted after a read of another tab during the load', async () => {
    const [channel] = tab.server.channels;
    if (!channel) throw new Error('no channel');
    // 51 and 53 are foreign, 52 is own and unknown here.
    tab.miss(1);
    tab.missOwn(1);
    tab.miss(1);
    tab.reconnect();
    await pass(40_000);
    tab.reconnect();
    await pass(LATENCY_MS * 0.6);
    // The read has counted 54, whose event comes after it.
    tab.miss(1);
    channel.read = 51;
    tab.emit(READ_UPDATED_EVENT, {
      channelId: channel.id,
      lastReadSeq: '51',
      unreadCount: 2,
      mentionCount: 0,
    });
    tab.deliver(54);
    // Before the check of a calm channel, which would hide a missing doubt.
    await pass(15_000);
    expect(tab.count()).toBe(2);
  });

  it('checks a mention the load had counted when the channel was read meanwhile', async () => {
    const [channel] = tab.server.channels;
    if (!channel) throw new Error('no channel');
    for (let sent = 0; sent < 6; sent += 1) tab.send();
    tab.server.mentions = 1;
    tab.reconnect();
    await pass(LATENCY_MS * 0.6);
    // Counted with the mention in 56; its event asks for another load, which has counted as well.
    tab.emit(MENTION_NEW_EVENT, mentionOf(56));
    await pass(LATENCY_MS);
    channel.read = 51;
    tab.emit(READ_UPDATED_EVENT, {
      channelId: channel.id,
      lastReadSeq: '51',
      unreadCount: 5,
      mentionCount: 1,
    });
    // Before the check of a calm channel, which would hide a missing doubt.
    await pass(15_000);
    expect(tab.mentions()).toBe(1);
  });

  it('forgets its guesses once a load has settled them', async () => {
    tab.send();
    tab.missOwn(1);
    tab.send();
    expect(tab.count()).toBe(3);
    await pass(10_000);
    expect(tab.count()).toBe(2);
    // The late event of the own message takes nothing back: the load has done that.
    tab.deliver(52, { own: true });
    expect(tab.count()).toBe(2);
  });

  it('a read in another tab does not hide the skipped messages above it', () => {
    tab.send();
    tab.miss(2);
    tab.send();
    expect(tab.count()).toBe(4);
    // The server counted before 52 to 54 existed.
    const read = { channelId: CHANNELS[0], lastReadSeq: '51', unreadCount: 0, mentionCount: 0 };
    tab.emit(READ_UPDATED_EVENT, read);
    expect(tab.count()).toBe(3);
  });

  it('what a read has counted is not counted again with the next message', () => {
    tab.send();
    tab.miss(8);
    tab.missOwn(2);
    const [channel] = tab.server.channels;
    if (!channel) throw new Error('no channel');
    channel.read = 53;
    const counted = tab.truth();
    const read = { channelId: CHANNELS[0], lastReadSeq: '53', unreadCount: counted };
    tab.emit(READ_UPDATED_EVENT, { ...read, mentionCount: 0 });
    expect(tab.count()).toBe(6);
    tab.send();
    // Never more than the distance from the pointer: 60 and 61, the own ones, are the only error.
    expect(tab.count()).toBe(9);
  });

  it('mentions do not cut the pause of a failing list short', async () => {
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(100_000);
    tab.server.loads = 0;
    for (let sent = 0; sent < 20; sent += 1) {
      tab.send();
      tab.emit(MENTION_NEW_EVENT, mentionOf(51 + sent));
      await pass(1_000);
    }
    expect(tab.server.loads).toBeLessThanOrEqual(1);
  });

  it('doubts do not cut the pause of a failing list short', async () => {
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(76_000);
    tab.server.loads = 0;
    // The next attempt is a minute away; a skipped seq asks for a check after five seconds.
    tab.send();
    tab.miss(1);
    tab.send();
    await pass(10_000);
    expect(tab.server.loads).toBe(0);
  });

  it('keeps a channel read while the list loads, without another load for it', async () => {
    tab.miss(3);
    tab.reconnect();
    await pass(LATENCY_MS);
    expect(tab.count()).toBe(3);
    tab.reconnect();
    await pass(LATENCY_MS * 0.75);
    const [channel] = tab.server.channels;
    if (!channel) throw new Error('no channel');
    channel.read = 53;
    const read = { channelId: channel.id, lastReadSeq: '53', unreadCount: 0, mentionCount: 0 };
    tab.emit(READ_UPDATED_EVENT, read);
    await pass(LATENCY_MS);
    expect(tab.count()).toBe(0);
    await pass(70_000);
    expect(tab.server.loads).toBe(2);
    expect(tab.count()).toBe(0);
  });

  it.each([
    ['works', undefined, 11],
    ['answers 429', apiError(429), 14],
    ['answers 503', apiError(503), 42],
    ['cannot be reached', () => new TypeError('Failed to fetch'), 42],
  ])(
    'ten busy minutes in two channels while the list %s: no storm, never too low',
    async (_name, fail, most) => {
      tab.missOwn(2);
      tab.miss(20);
      tab.server.fail = fail;
      tab.reconnect();
      // Messages from the first moment on, so also during every load and between its attempts.
      for (let sent = 0; sent < 3_000; sent += 1) {
        tab.send(sent % 2);
        await pass(200);
        expect(tab.count(0)).toBeGreaterThanOrEqual(tab.truth(0));
        expect(tab.count(1)).toBe(tab.truth(1));
      }
      expect(tab.server.loads).toBeLessThanOrEqual(most);
      tab.server.fail = undefined;
      await pass(70_000);
      expect(tab.count(0)).toBe(tab.truth(0));
      expect(tab.count(1)).toBe(tab.truth(1));
    },
  );

  it('checks a chat with a message every six seconds at most once a minute', async () => {
    tab.reconnect();
    await pass(1_000);
    tab.server.loads = 0;
    for (let sent = 0; sent < 100; sent += 1) {
      tab.send();
      await pass(6_000);
    }
    expect(tab.server.loads).toBeLessThanOrEqual(11);
    expect(tab.count()).toBe(100);
  });

  it('does not load the list for every one of many mentions', async () => {
    for (let sent = 0; sent < 300; sent += 1) {
      tab.send();
      const [channel] = tab.server.channels;
      tab.emit(MENTION_NEW_EVENT, {
        channelId: channel?.id,
        messageId: '019a8f00-0000-7000-8000-0000000000f3',
        seq: String(channel?.last),
        authorId: PEER,
        kind: 'USER',
      });
      await pass(200);
    }
    expect(tab.server.loads).toBeLessThanOrEqual(12);
    expect(tab.count()).toBe(300);
  });
});

describe('unread lists in a stream that never pauses (UL-808)', () => {
  let tab: ReturnType<typeof open>;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    sessionStore.setState({ accessToken: 'token-0' });
    tab = open();
    await pass(60_000);
    tab.server.loads = 0;
    tab.server.answers = 0;
  });
  afterEach(() => {
    tab.close();
    sessionStore.setState({ accessToken: undefined });
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** Messages in channel `index`, one each `every` ms. */
  const stream = async (ms: number, every: number, index: number) => {
    for (let at = 0; at < ms; at += every) {
      tab.send(index);
      await pass(every);
    }
  };

  it.each([0, 1])(
    'finishes a load slower than the messages that arrive in channel %i meanwhile',
    async (index) => {
      tab.miss(7);
      tab.server.latency = 8_000;
      tab.reconnect();
      await stream(10_000, 200, index);
      expect(tab.server).toMatchObject({ loads: 1, answers: 1 });
      expect(tab.count(0)).toBe(tab.truth(0));
      expect(tab.count(1)).toBe(tab.truth(1));
      await stream(600_000, 200, index);
      expect(tab.server.loads).toBeLessThanOrEqual(12);
      expect(tab.server.loads - tab.server.answers).toBeLessThanOrEqual(1);
      expect(tab.count(0)).toBe(tab.truth(0));
      expect(tab.count(1)).toBe(tab.truth(1));
    },
  );

  it.each([200, 1_000, 4_000])(
    'corrects a count while messages arrive in another channel every %i ms',
    async (every) => {
      // Also right after a load, when each of those messages raises a doubt of its own.
      tab.reconnect();
      await pass(1_000);
      tab.send(0);
      tab.missOwn(1);
      tab.send(0);
      expect(tab.count(0)).toBe(3);
      await stream(8_000, every, 1);
      expect(tab.count(0)).toBe(2);
      tab.server.loads = 0;
      await stream(600_000, every, 1);
      expect(tab.server.loads).toBeLessThanOrEqual(11);
      expect(tab.count(1)).toBe(tab.truth(1));
    },
  );

  it('still waits for a pause in the doubtful channel itself, at most a minute', async () => {
    tab.send(0);
    tab.missOwn(1);
    await stream(50_000, 1_000, 0);
    expect(tab.server.loads).toBe(0);
    await stream(15_000, 1_000, 0);
    expect(tab.server.loads).toBe(1);
    await pass(70_000);
    expect(tab.count(0)).toBe(tab.truth(0));
  });

  it('loads the list at most four times a minute, however many doubts come up', async () => {
    for (let sent = 0; sent < 100; sent += 1) {
      tab.missOwn(1, sent % 2);
      tab.send(sent % 2);
      await pass(6_000);
    }
    expect(tab.server.loads).toBeLessThanOrEqual(41);
    expect(tab.server.loads).toBeGreaterThan(0);
  });

  it('counts the pause between two such loads from the real start of a postponed one', async () => {
    const begin = Date.now();
    tab.server.starts.length = 0;
    tab.send(0);
    tab.miss(1);
    tab.send(0);
    await pass(3_000);
    tab.server.latency = 5_000;
    tab.reconnect();
    await pass(2_500);
    tab.server.latency = LATENCY_MS;
    // The check was due at 5 s, during that load: it starts with the answer, at 8 s.
    await pass(3_500);
    tab.miss(1);
    tab.send(0);
    await pass(60_000);
    const starts = tab.server.starts.map((at) => Math.round((at - begin) / 1_000));
    expect(starts).toEqual([3, 8, 23]);
    expect(tab.count(0)).toBe(tab.truth(0));
  });

  it.each([
    ['', false],
    [', also with another doubt meanwhile', true],
  ])(
    'counts that pause from the moment a load paused without a network starts%s',
    async (_name, again) => {
      tab.queryClient.mount();
      const begin = Date.now();
      tab.server.starts.length = 0;
      tab.send(0);
      tab.miss(1);
      tab.send(0);
      onlineManager.setOnline(false);
      await pass(22_000);
      if (again) {
        // The same answer settles it.
        tab.miss(1);
        tab.send(0);
      }
      await pass(8_000);
      expect(tab.server.starts).toEqual([]);
      onlineManager.setOnline(true);
      await pass(1_000);
      tab.miss(1);
      tab.send(0);
      await pass(60_000);
      const starts = tab.server.starts.map((at) => Math.round((at - begin) / 1_000));
      expect(starts).toEqual([30, 45]);
      expect(tab.count(0)).toBe(tab.truth(0));
      tab.queryClient.unmount();
    },
  );

  describe('after the attempts for a 401 ran out', () => {
    beforeEach(async () => {
      tab.server.fail = apiError(401);
      tab.reconnect();
      await pass(600_000);
      expect(tab.server.loads).toBe(6);
      tab.miss(3);
    });

    it('loads the list once the session has a new token, and answers doubts again', async () => {
      tab.server.fail = undefined;
      await pass(60_000);
      expect(tab.server.loads).toBe(6);
      sessionStore.setState({ accessToken: 'token-1' });
      await pass(1_000);
      expect(tab.server.loads).toBe(7);
      expect(tab.count(0)).toBe(3);
      tab.send(0);
      tab.missOwn(1);
      tab.send(0);
      await pass(6_000);
      expect(tab.count(0)).toBe(5);
    });

    it('asks once a minute at most while every new token is refused too', async () => {
      tab.server.loads = 0;
      for (let second = 0; second < 600; second += 1) {
        sessionStore.setState({ accessToken: `token-${String(second)}-refused` });
        await pass(1_000);
      }
      expect(tab.server.loads).toBeGreaterThan(5);
      expect(tab.server.loads).toBeLessThanOrEqual(11);
    });

    it('does nothing when the session ends or the subscription has stopped', async () => {
      tab.server.loads = 0;
      sessionStore.setState({ accessToken: undefined });
      tab.unsubscribe();
      sessionStore.setState({ accessToken: 'next-user' });
      await pass(600_000);
      expect(tab.server.loads).toBe(0);
    });
  });

  /** A repeatable source of chance (mulberry32). */
  const chance = (seed: number) => {
    let state = seed;
    return () => {
      state = (state + 0x6d2b79f5) | 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
    };
  };

  it.each(Array.from({ length: 40 }, (_, seed) => seed + 1))(
    'comes back to the truth of the server after any trouble, seed %i',
    async (seed) => {
      const random = chance(seed);
      // The real client: it continues paused loads when the network is back.
      tab.queryClient.mount();
      const late: { seq: number; index: number; own: boolean }[] = [];
      const faults = [undefined, undefined, apiError(401), apiError(503), apiError(429)];
      for (let step = 0; step < 200; step += 1) {
        const index = random() < 0.5 ? 0 : 1;
        const dice = random();
        if (dice < 0.5) tab.send(index);
        else if (dice < 0.6) tab.miss(1, index);
        else if (dice < 0.65) tab.missOwn(1, index);
        else if (dice < 0.75) {
          const own = random() < 0.4;
          if (own) tab.missOwn(1, index);
          else tab.miss(1, index);
          late.push({ seq: tab.server.channels[index]?.last ?? 0, index, own });
        } else if (dice < 0.85) {
          for (const { seq, index: where, own } of late.splice(0)) {
            tab.deliver(seq, { index: where, own });
          }
        } else if (dice < 0.9) tab.server.fail = faults[Math.floor(random() * faults.length)];
        else if (dice < 0.92) tab.reconnect();
        else if (dice < 0.94) onlineManager.setOnline(!onlineManager.isOnline());
        else if (dice < 0.96) {
          const channel = tab.server.channels[index];
          if (channel) {
            channel.read = channel.last;
            tab.emit(READ_UPDATED_EVENT, {
              channelId: channel.id,
              lastReadSeq: String(channel.read),
              unreadCount: 0,
              mentionCount: 0,
            });
          }
        } else tab.server.latency = random() < 0.5 ? LATENCY_MS : 6_000;
        await pass(random() * 3_000);
      }
      // The server works again, and the session has a fresh token. Channel 1 never pauses.
      onlineManager.setOnline(true);
      tab.server.fail = undefined;
      tab.server.latency = LATENCY_MS;
      sessionStore.setState({ accessToken: `token-${String(seed)}` });
      tab.send(0);
      tab.server.loads = 0;
      await stream(150_000, 1_000, 1);
      expect(tab.count(0)).toBe(tab.truth(0));
      expect(tab.server.loads).toBeLessThanOrEqual(10);
      // Channel 1 may count a message twice that came between the start of a load and its snapshot,
      // when the user has own messages there this tab knows nothing of (UL-796): until a pause.
      expect(tab.count(1)).toBeGreaterThanOrEqual(tab.truth(1));
      await pass(70_000);
      expect(tab.count(1)).toBe(tab.truth(1));
      tab.queryClient.unmount();
    },
  );
});

describe('a channel that has gone calm (UL-796)', () => {
  let tab: ReturnType<typeof open>;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    tab = open();
    await pass(60_000);
    tab.server.loads = 0;
  });
  afterEach(() => {
    tab.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('finds the last message although its event was lost', async () => {
    tab.send();
    await pass(2_000);
    tab.miss(1);
    await pass(27_000);
    expect(tab.count()).toBe(1);
    await pass(2_000);
    expect(tab.count()).toBe(2);
  });

  it('finds it also when the list was loaded between the last event and the lost one', async () => {
    tab.send();
    await pass(2_000);
    tab.reconnect();
    await pass(2_000);
    tab.miss(1);
    await pass(27_000);
    expect(tab.count()).toBe(2);
  });

  it('finds a mention whose event was lost', async () => {
    tab.server.mentions = 1;
    tab.send();
    await pass(31_000);
    expect(tab.mentions()).toBe(1);
  });

  it('finds a message lost after a mention whose own message was lost too', async () => {
    tab.miss(1);
    tab.server.mentions = 1;
    tab.emit(MENTION_NEW_EVENT, {
      channelId: CHANNELS[0],
      messageId: '019a8f00-0000-7000-8000-0000000000f1',
      seq: '51',
      authorId: PEER,
      kind: 'USER',
    });
    await pass(2_000);
    expect(tab.count()).toBe(1);
    tab.miss(1);
    await pass(29_000);
    expect(tab.count()).toBe(2);
  });

  it('is checked once after a burst, and never while the messages go on', async () => {
    for (let sent = 0; sent < 300; sent += 1) {
      tab.send();
      await pass(1_000);
    }
    expect(tab.server.loads).toBe(0);
    await pass(31_000);
    expect(tab.server.loads).toBe(1);
    await pass(1_800_000);
    expect(tab.server.loads).toBe(1);
  });

  it('is checked at a random moment, not by all tabs together', async () => {
    vi.mocked(Math.random).mockReturnValue(0.9);
    tab.send();
    await pass(56_000);
    expect(tab.server.loads).toBe(0);
    await pass(2_000);
    expect(tab.server.loads).toBe(1);
  });

  it('shares one check a minute with the other channels, and a busy one does not put it off', async () => {
    tab.send(1);
    for (let second = 0; second < 60; second += 1) {
      tab.send(0);
      await pass(1_000);
    }
    expect(tab.server.loads).toBe(1);
    // Channel 1 again, calm at 91 s; the last check was at 30 s, so both channels share the next one.
    tab.send(1);
    await pass(300_000);
    expect(tab.server.loads).toBe(2);
  });

  it('is checked again when a message came during the check', async () => {
    tab.server.latency = 2_000;
    tab.send();
    await pass(31_500);
    expect(tab.server.loads).toBe(1);
    tab.send();
    tab.miss(1);
    await pass(63_000);
    expect(tab.server.loads).toBe(2);
    expect(tab.count()).toBe(3);
  });

  it('is checked in all lists that hold it together', async () => {
    let loads = 0;
    const other = new QueryObserver<ListChannelsResponse>(tab.queryClient, {
      queryKey: getChannelListQueryKey('team', 'MOBILE'),
      queryFn: () => {
        loads += 1;
        return tab.queryClient.getQueryData(getChannelListQueryKey('team', 'WEB')) ?? [];
      },
    });
    const stop = other.subscribe(() => undefined);
    await pass(40_000);
    loads = 0;
    tab.send();
    await pass(31_000);
    expect([tab.server.loads, loads]).toEqual([1, 1]);
    stop();
  });

  it('leaves the turn to another list when its own list waits for a retry', async () => {
    const id = '019a8f00-0000-7000-8000-0000000000e3';
    const [listed] =
      tab.queryClient.getQueryData<ListChannelsResponse>(getChannelListQueryKey('team', 'WEB')) ??
      [];
    if (!listed) throw new Error('no channel');
    let loads = 0;
    const stop = observeOther(tab, () => {
      loads += 1;
      return Promise.resolve([{ ...listed, id }]);
    });
    await pass(1_000);
    loads = 0;
    tab.server.channels.push({ id, last: 50, read: 50, own: new Set() });
    tab.send(0);
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(10_000);
    tab.send(2);
    await pass(31_000);
    expect(loads).toBe(1);
    stop();
  });

  it('is checked although a retry that began before the pause was over is still running', async () => {
    tab.send();
    await pass(20_000);
    tab.server.fail = apiError(429);
    tab.reconnect();
    await pass(1_000);
    tab.server.fail = undefined;
    tab.server.latency = 8_000;
    // The retry starts at 25 s, the server counts at 29 s, and the next message is lost.
    await pass(8_500);
    tab.miss(1);
    await pass(4_000);
    expect(tab.count()).toBe(1);
    await pass(10_000);
    expect(tab.count()).toBe(2);
  });

  it.each(['is hidden', 'has no network'])(
    'a list that %s leaves the shared check to the next one (UL-837)',
    async (what) => {
      tab.queryClient.mount();
      const id = '019a8f00-0000-7000-8000-0000000000e3';
      const [listed] =
        tab.queryClient.getQueryData<ListChannelsResponse>(getChannelListQueryKey('team', 'WEB')) ??
        [];
      if (!listed) throw new Error('no channel');
      let loads = 0;
      const stop = observeOther(tab, () => {
        loads += 1;
        return Promise.resolve([{ ...listed, id }]);
      });
      await pass(40_000);
      loads = 0;
      tab.server.loads = 0;
      tab.server.channels.push({ id, last: 50, read: 50, own: new Set() });
      tab.send(0);
      await pass(10_000);
      tab.send(2);
      if (what === 'is hidden') tab.hide();
      else onlineManager.setOnline(false);
      // The check of channel 0 is due at 30 s, that of channel 2 at 40 s.
      await pass(25_000);
      expect([tab.server.loads, loads]).toEqual([0, 0]);
      onlineManager.setOnline(true);
      await pass(10_000);
      expect(loads).toBe(1);
      stop();
      tab.queryClient.unmount();
    },
  );

  it('waits for a minute after the check of another list', async () => {
    const id = '019a8f00-0000-7000-8000-0000000000e3';
    const [listed] =
      tab.queryClient.getQueryData<ListChannelsResponse>(getChannelListQueryKey('team', 'WEB')) ??
      [];
    if (!listed) throw new Error('no channel');
    let loads = 0;
    const other = new QueryObserver<ListChannelsResponse>(tab.queryClient, {
      queryKey: getChannelListQueryKey('team', 'MOBILE'),
      queryFn: () => {
        loads += 1;
        return [{ ...listed, id }];
      },
    });
    const stop = other.subscribe(() => undefined);
    await pass(40_000);
    loads = 0;
    tab.send();
    await pass(10_000);
    tab.server.channels.push({ id, last: 50, read: 50, own: new Set() });
    tab.send(2);
    await pass(75_000);
    expect([tab.server.loads, loads]).toEqual([1, 0]);
    await pass(10_000);
    expect([tab.server.loads, loads]).toEqual([1, 1]);
    stop();
  });
});

describe('the first load of a list (UL-796)', () => {
  let tab: ReturnType<typeof open>;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    tab = open();
    // The server has counted, its answer is on the way.
    await pass(LATENCY_MS * 0.75);
    expect(tab.count()).toBeUndefined();
  });
  afterEach(() => {
    tab.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('counts a message that arrives meanwhile', async () => {
    tab.send();
    await pass(LATENCY_MS);
    expect(tab.count()).toBe(1);
    await pass(20_000);
    expect(tab.server.loads).toBe(1);
  });

  it('checks the list after a message that came before the user was known', async () => {
    tab.queryClient.removeQueries({ queryKey: getAuthMeQueryKey() });
    tab.send();
    await pass(LATENCY_MS);
    tab.queryClient.setQueryData(getAuthMeQueryKey(), { id: ME });
    await pass(6_000);
    expect(tab.count()).toBe(1);
    expect(tab.server.loads).toBe(2);
  });

  it('keeps a read of another tab that comes meanwhile', async () => {
    const [channel] = tab.server.channels;
    if (!channel) throw new Error('no channel');
    tab.miss(4);
    tab.deliver(54);
    channel.read = 53;
    tab.emit(READ_UPDATED_EVENT, {
      channelId: channel.id,
      lastReadSeq: '53',
      unreadCount: 1,
      mentionCount: 0,
    });
    await pass(LATENCY_MS);
    expect(tab.lastRead()).toBe('53');
    expect(tab.count()).toBe(1);
  });

  it('checks the count when a message follows a read of another tab', async () => {
    tab.close();
    tab = open();
    const [first] = tab.server.channels;
    if (!first) throw new Error('no channel');
    tab.miss(2);
    await pass(LATENCY_MS * 0.6);
    // The server has counted 51 and 52; now 53, a read of 51 elsewhere, and 54.
    tab.send();
    first.read = 51;
    const read = { channelId: first.id, lastReadSeq: '51', unreadCount: 2, mentionCount: 0 };
    tab.emit(READ_UPDATED_EVENT, read);
    tab.send();
    // Before the check of a calm channel, which would hide a missing doubt.
    await pass(15_000);
    expect(tab.count()).toBe(3);
  });

  it('checks a count raised by a message the answer may have counted', async () => {
    tab.close();
    tab = open();
    tab.missOwn(1);
    tab.miss(1);
    await pass(LATENCY_MS * 0.6);
    // Counted by the server already, but the own 51 is not known here.
    tab.deliver(52);
    await pass(LATENCY_MS);
    expect(tab.count()).toBe(2);
    // Before the check of a calm channel, which would hide a missing doubt.
    await pass(15_000);
    expect(tab.count()).toBe(1);
  });

  it('takes nothing from an answer the previous user had asked for', async () => {
    const [channel] = tab.server.channels;
    if (!channel) throw new Error('no channel');
    const read = { channelId: channel.id, lastReadSeq: '53', unreadCount: 0, mentionCount: 0 };
    tab.emit(READ_UPDATED_EVENT, read);
    tab.queryClient.setQueryData(getAuthMeQueryKey(), { id: PEER });
    await pass(LATENCY_MS);
    // Neither the other user's read nor the end their answer has shown.
    expect(tab.lastRead()).toBe('50');
    await pass(6_000);
    expect(tab.server.loads).toBe(2);
  });

  it('finds messages lost before an own one that comes meanwhile', async () => {
    tab.miss(3);
    tab.missOwn(1);
    tab.deliver(54, { own: true });
    await pass(LATENCY_MS * 2);
    expect(tab.count()).toBe(3);
    expect(tab.server.loads).toBe(2);
  });
});

describe('two lists with the same channel (UL-796)', () => {
  it('an answer that a newer one has overtaken hides no message', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const tab = open();
    const other = getChannelListQueryKey('team', 'MOBILE');
    const stop = observeOther(tab, async () => {
      const [first] = tab.server.channels;
      const [listed] =
        tab.queryClient.getQueryData<ListChannelsResponse>(getChannelListQueryKey('team', 'WEB')) ??
        [];
      const counted = tab.truth();
      await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
      return listed && first
        ? [{ ...listed, lastReadSeq: String(first.read), unreadCount: counted }]
        : [];
    });
    await pass(1_000);
    void tab.queryClient.invalidateQueries({ queryKey: other });
    await pass(LATENCY_MS * 2);
    for (let sent = 0; sent < 3; sent += 1) tab.send();
    // The server counts 51..53 for the first list. Then the own 54 and 55 come.
    tab.server.latency = 2_000;
    tab.reconnect();
    await pass(1_100);
    tab.missOwn(1);
    tab.deliver(54, { own: true });
    tab.send();
    // The second list asks later and is answered first.
    void tab.queryClient.invalidateQueries({ queryKey: other });
    await pass(LATENCY_MS * 2);
    expect(tab.queryClient.getQueryData<ListChannelsResponse>(other)?.[0]?.unreadCount).toBe(4);
    await pass(1_000);
    expect(tab.count()).toBe(4);
    stop();
    tab.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
});

describe('own messages of another device among the unread ones (UL-796)', () => {
  let tab: ReturnType<typeof open>;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    tab = open();
    await pass(1_000);
    // 51 and 52 are foreign, 53..55 own and unknown here; 56 comes, and the list is checked.
    tab.miss(2);
    tab.missOwn(3);
    tab.send();
    tab.reconnect();
    await pass(70_000);
    expect(tab.count()).toBe(3);
  });
  afterEach(() => {
    tab.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('a message the running load has counted is not counted twice', async () => {
    tab.reconnect();
    await pass(LATENCY_MS * 0.25);
    tab.send();
    await pass(LATENCY_MS);
    expect(tab.count()).toBe(4);
  });

  it('own messages that come out of order around a load are left out once', async () => {
    // 57 foreign, 58..60 own: 60 comes first and asks for a load, 59 only after its answer.
    tab.send();
    tab.missOwn(3);
    tab.deliver(60, { own: true });
    await pass(LATENCY_MS * 0.2);
    tab.deliver(58, { own: true });
    await pass(LATENCY_MS * 2);
    tab.send();
    await pass(LATENCY_MS);
    tab.deliver(59, { own: true });
    await pass(LATENCY_MS);
    expect(tab.count()).toBe(tab.truth());
  });

  it('an event that is more than half a minute late is not counted twice', async () => {
    tab.miss(1);
    tab.reconnect();
    await pass(40_000);
    expect(tab.count()).toBe(4);
    tab.deliver(57);
    expect(tab.count()).toBe(4);
    tab.send();
    expect(tab.count()).toBe(5);
  });
});

describe('a reader who is the stand-in of pull request messages (UL-1044)', () => {
  let tab: ReturnType<typeof open>;
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    sessionStore.setState({ accessToken: 'token-0' });
    tab = open();
    await pass(60_000);
    tab.server.loads = 0;
  });
  afterEach(() => {
    tab.close();
    sessionStore.setState({ accessToken: undefined });
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  type Kind = 'peer' | 'own' | 'pull request';
  /** One message on the server, by its rules: only an own one may move the pointer with it. */
  const post = (kind: Kind): number => {
    const channel = tab.server.channels[0]!;
    const nothingUnread = tab.truth() === 0;
    const seq = (channel.last += 1);
    if (kind === 'own') {
      channel.own.add(seq);
      if (nothingUnread) channel.read = seq;
    }
    return seq;
  };
  const announce = (seq: number, kind: Kind) => {
    tab.deliver(seq, { own: kind === 'own', isPullRequest: kind === 'pull request' });
  };
  const read = (seq: number) => {
    const channel = tab.server.channels[0]!;
    channel.read = Math.max(channel.read, seq);
    tab.emit(READ_UPDATED_EVENT, {
      channelId: channel.id,
      lastReadSeq: String(channel.read),
      unreadCount: tab.truth(),
      mentionCount: 0,
    });
  };
  const sequence = (seed: number) => {
    let state = seed;
    return () => (state = (state * 16_807) % 2_147_483_647) / 2_147_483_647;
  };
  const seeds = Array.from({ length: 40 }, (_, index) => (index + 1) * 7_919);
  const pick = (dice: number): Kind => (dice < 0.4 ? 'pull request' : dice < 0.75 ? 'own' : 'peer');

  it.each(seeds)('has the number of the server after every event in order, seed %i', (seed) => {
    const random = sequence(seed);
    for (let step = 0; step < 60; step += 1) {
      const { read: from, last } = tab.server.channels[0]!;
      if (random() < 0.15) read(from + Math.ceil(random() * (last - from)));
      else {
        const kind = pick(random());
        announce(post(kind), kind);
      }
      expect(tab.count()).toBe(tab.truth());
      expect(tab.lastRead()).toBe(String(tab.server.channels[0]!.read));
    }
    // Every number came from the events themselves.
    expect(tab.server.loads).toBe(0);
  });

  it.each(seeds)('comes to it when they are late, lost or repeated, seed %i', async (seed) => {
    const random = sequence(seed);
    const late: [number, Kind][] = [];
    for (let step = 0; step < 80; step += 1) {
      const dice = random();
      const { read: from, last } = tab.server.channels[0]!;
      if (dice < 0.1) read(from + Math.ceil(random() * (last - from)));
      else if (dice < 0.6) {
        const kind = pick(random());
        const seq = post(kind);
        const fate = random();
        if (fate < 0.35) late.push([seq, kind]);
        else if (fate < 0.9) announce(seq, kind);
        if (fate > 0.8) announce(seq, kind);
      } else if (dice < 0.9) {
        const [event] = late.splice(Math.floor(random() * late.length), 1);
        if (event) announce(...event);
      } else tab.server.latency = random() < 0.5 ? LATENCY_MS : 4_000;
      await pass(random() * 2_000);
    }
    for (const event of late) announce(...event);
    tab.server.latency = LATENCY_MS;
    await pass(130_000);
    expect(tab.count()).toBe(tab.truth());
    expect(tab.lastRead()).toBe(String(tab.server.channels[0]!.read));
    expect(tab.server.loads).toBeLessThanOrEqual(60);

    // Reading to the end leaves no badge.
    read(tab.server.channels[0]!.last);
    expect(tab.count()).toBe(0);
    await pass(130_000);
    expect(tab.count()).toBe(0);
  });
});
