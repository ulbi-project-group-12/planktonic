import {
  InfiniteQueryObserver,
  type Query,
  type QueryClient,
  QueryObserver,
} from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from './query-client';
import { sessionStore } from './session';
import {
  beginPartialRead,
  CONFIRM_LIMIT_MS,
  isDataHeldBack,
  keepUnconfirmedDataOut,
  onUnconfirmedChange,
  PAGE_CONFIRM_LIMIT_MS,
  unconfirmedState,
} from './unconfirmed-data';

// The rows of one list, with "load more": entities/notification/model/unconfirmed-rows.test.ts.

const covers = ({ queryKey }: Query) => queryKey[0] === 'list';
const settle = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

interface Read {
  /** How many connects there had been when it was asked. */
  connect: number;
  signal: AbortSignal;
  answer: (data: unknown) => void;
  fail: () => void;
}

/** One query against a server that the test answers by hand. */
function watch(queryClient: QueryClient, key: readonly unknown[], connects = () => 0) {
  const reads: Read[] = [];
  const observer = new QueryObserver<unknown>(queryClient, {
    queryKey: key,
    queryFn: ({ signal }) =>
      new Promise((resolve, reject) => {
        reads.push({
          connect: connects(),
          signal,
          answer: resolve,
          fail: () => {
            reject(new Error('unreachable'));
          },
        });
      }),
  });
  return {
    observer,
    reads,
    open: () => observer.subscribe(() => undefined),
    data: () => queryClient.getQueryData(key),
    query: () => queryClient.getQueryCache().find({ queryKey: key })!,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('keepUnconfirmedDataOut (UL-1115)', () => {
  async function two() {
    const queryClient = createQueryClient({ retry: false });
    const keeper = keepUnconfirmedDataOut(queryClient, { covers });
    const first = watch(queryClient, ['list', 1]);
    const second = watch(queryClient, ['list', 2]);
    for (const list of [first, second]) {
      list.open();
      list.reads[0]!.answer('old');
    }
    await settle();
    const connect = async () => {
      keeper.doubt();
      void queryClient.invalidateQueries({ predicate: covers });
      await settle();
    };
    return { queryClient, keeper, first, second, connect };
  }

  it('answers for each list alone', async () => {
    const { first, second, connect } = await two();
    await connect();
    first.reads[1]!.answer('new');
    second.reads[1]!.fail();
    await settle();
    expect([first.data(), second.data()]).toEqual(['new', undefined]);
    expect([first, second].map((list) => isDataHeldBack(list.query()))).toEqual([false, true]);
    await settle(CONFIRM_LIMIT_MS);
    expect(first.data()).toBe('new');
  });

  it('leaves what it does not cover alone', async () => {
    const { queryClient, connect } = await two();
    const page = watch(queryClient, ['page']);
    page.open();
    page.reads[0]!.answer('form');
    await settle();
    void page.observer.refetch();
    await connect();
    page.reads[1]!.fail();
    await settle(CONFIRM_LIMIT_MS);
    expect(page.data()).toBe('form');
  });

  it('takes a good answer also when somebody writes to the list on it first', async () => {
    const queryClient = createQueryClient({ retry: false });
    // Heard before the keeper: as the unread counts that are laid over a loaded list.
    queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual)
        return;
      const data = `${String(event.query.state.data)}, counted`;
      queryClient.setQueryData(event.query.queryKey, data);
    });
    const keeper = keepUnconfirmedDataOut(queryClient, { covers });
    const list = watch(queryClient, ['list', 1]);
    list.open();
    list.reads[0]!.answer('old');
    await settle();
    keeper.doubt();
    void queryClient.invalidateQueries({ predicate: covers });
    await settle(CONFIRM_LIMIT_MS);
    expect(list.data()).toBeUndefined();
    list.reads[1]!.answer('new');
    await settle();
    expect(list.data()).toBe('new, counted');
  });

  it('keeps the data while there is no connection and nobody asks', async () => {
    const { keeper, first, connect } = await two();
    await connect();
    first.reads[1]!.answer('new');
    await settle();
    keeper.unheard();
    await settle(3_600_000);
    expect(first.data()).toBe('new');
  });

  it('keeps the data of a failed read on a live connection: a loss would have been heard', async () => {
    const { keeper, first } = await two();
    keeper.heard();
    void first.observer.refetch();
    first.reads[1]!.fail();
    await settle();
    expect(first.data()).toBe('old');
  });

  it('reads a list again at the limit when somebody has cancelled its reread', async () => {
    const { queryClient, first, second, connect } = await two();
    await connect();
    await queryClient.cancelQueries({ queryKey: ['list', 1] });
    await settle(CONFIRM_LIMIT_MS);
    // The other one is still being read: nothing is asked twice.
    expect([first.reads.length, second.reads.length]).toEqual([3, 2]);
    expect(first.data()).toBeUndefined();
    first.reads[2]!.answer('new');
    await settle();
    expect(first.data()).toBe('new');
  });

  it('asks for no second read at the limit while the first one is on its way', async () => {
    const queryClient = createQueryClient({ retry: false });
    const reread = vi.fn();
    const keeper = keepUnconfirmedDataOut(queryClient, { covers, reread });
    const list = watch(queryClient, ['list', 1]);
    list.open();
    list.reads[0]!.answer('old');
    await settle();
    keeper.doubt();
    void queryClient.invalidateQueries({ predicate: covers });
    await settle(CONFIRM_LIMIT_MS);
    expect(list.data()).toBeUndefined();
    expect(reread).not.toHaveBeenCalled();
  });

  it('forgets a list that has left the cache, and everything once it is stopped', async () => {
    const { queryClient, keeper, first, second, connect } = await two();
    await connect();
    const removed = first.query();
    second.reads[1]!.fail();
    await settle();
    queryClient.removeQueries({ queryKey: ['list', 1] });
    await settle(CONFIRM_LIMIT_MS);
    expect(isDataHeldBack(removed)).toBe(false);
    keeper.stop();
    expect(isDataHeldBack(second.query())).toBe(false);
    queryClient.setQueryData(['list', 2], 'of the next account');
    expect(second.data()).toBe('of the next account');
  });

  /**
   * Connects, disconnects, late answers, failures, cancels, live writes, closing and opening, in
   * random order, against the rule itself: what is shown was read after the last connect, or that
   * connect is less than the limit ago and the person has been looking at it since.
   */
  it.each(Array.from({ length: 60 }, (_, seed) => seed + 1))(
    'never shows unconfirmed data for longer than the limit (seed %i)',
    async (seed) => {
      let state = seed * 7919;
      const below = (n: number) => {
        state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
        return (state >> 8) % n;
      };
      const queryClient = createQueryClient({ retry: false });
      let connects = 0;
      /** When the doubt that is still open began, by list; a later connect does not start it anew. */
      const doubtedAt = new Map<number, number>();
      const keeper = keepUnconfirmedDataOut(queryClient, { covers });
      /** How to close each list that is open. */
      const closers = new Map<number, () => void>();
      const lists = [0, 1].map((n) => ({ ...watch(queryClient, ['list', n], () => connects), n }));
      for (const list of lists) closers.set(list.n, list.open());
      for (const { reads } of lists) reads[0]!.answer({ connect: 0 });
      await settle();

      for (let step = 0; step < 120; step += 1) {
        const list = lists[below(2)]!;
        const act = below(9);
        if (act === 0) {
          connects += 1;
          keeper.doubt();
          for (const { n } of lists) if (!doubtedAt.has(n)) doubtedAt.set(n, Date.now());
          void queryClient.invalidateQueries({ predicate: covers });
        } else if (act === 1) keeper.unheard();
        else if (act === 2 || act === 3) {
          // Any read, also one that was cancelled long ago.
          const read = list.reads[below(list.reads.length)]!;
          const isCounted = !read.signal.aborted && list.query().state.fetchStatus === 'fetching';
          read.answer({ connect: read.connect });
          await settle();
          if (isCounted && read === list.reads.at(-1) && read.connect === connects) {
            expect(list.data()).toEqual({ connect: connects });
          }
        } else if (act === 4) list.reads.at(-1)!.fail();
        else if (act === 5) void queryClient.cancelQueries({ queryKey: ['list', list.n] });
        else if (act === 6) {
          // A live event changes the cached rows and never makes any.
          queryClient.setQueryData(
            ['list', list.n],
            (rows: { connect: number } | undefined) => rows && { ...rows },
          );
        } else if (act === 7) {
          const close = closers.get(list.n);
          if (close) {
            close();
            closers.delete(list.n);
          } else closers.set(list.n, list.open());
        } else await settle(below(CONFIRM_LIMIT_MS));
        await settle();

        for (const { n, data } of lists) {
          const shown = data() as { connect: number } | undefined;
          if (shown?.connect === connects) doubtedAt.delete(n);
          else if (shown) {
            expect(Date.now() - doubtedAt.get(n)!).toBeLessThan(CONFIRM_LIMIT_MS);
          }
        }
      }
      // A good answer at the end brings every open list back.
      keeper.doubt();
      connects += 1;
      for (const list of lists) {
        if (!closers.has(list.n)) closers.set(list.n, list.open());
        void list.observer.refetch();
        await settle();
        list.reads.at(-1)!.answer({ connect: connects });
        await settle(CONFIRM_LIMIT_MS);
        expect(list.data()).toEqual({ connect: connects });
      }
      keeper.stop();
    },
  );
});

describe('keepUnconfirmedDataOut for a page that keeps its data (UL-1120)', () => {
  async function page() {
    const queryClient = createQueryClient({ retry: false });
    const keeper = keepUnconfirmedDataOut(queryClient, { covers, keepsData: true });
    const list = watch(queryClient, ['list', 1]);
    const close = list.open();
    list.reads[0]!.answer('old');
    await settle();
    const reread = async () => {
      void queryClient.invalidateQueries({ predicate: covers });
      await settle();
    };
    const connect = async () => {
      keeper.doubt();
      await reread();
    };
    const state = () => unconfirmedState(queryClient, ['list', 1]);
    return { queryClient, keeper, list, close, reread, connect, state };
  }

  it('hides after a failure, keeps the data, and shows it after a good answer only', async () => {
    const { queryClient, list, reread, connect, state } = await page();
    const heard = vi.fn();
    const stop = onUnconfirmedChange(heard);
    await connect();
    expect(state()).toBeNull();
    list.reads[1]!.fail();
    await settle();
    expect([state(), list.data()]).toEqual(['failed', 'old']);
    queryClient.setQueryData(['list', 1], 'old and live');
    await settle();
    expect(state()).toBe('failed');
    await reread();
    expect(state()).toBe('failed');
    list.reads[2]!.answer('new');
    await settle();
    expect([state(), list.data()]).toEqual([null, 'new']);
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
  });

  it('hides at its own, longer limit', async () => {
    const { list, connect, state } = await page();
    await connect();
    await settle(PAGE_CONFIRM_LIMIT_MS - 1);
    expect(state()).toBeNull();
    await settle(1);
    expect(state()).toBe('late');
    list.reads[1]!.answer('new');
    await settle();
    expect(state()).toBeNull();
  });

  it('gives the read after a good partial one the whole limit, and only after this connect', async () => {
    const { queryClient, keeper, list, reread, state } = await page();
    keeper.doubt();
    const before = beginPartialRead(queryClient, ['list', 1]);
    await settle(6_000);
    before.extend();
    await reread();
    await settle(6_000);
    expect(state()).toBeNull();
    keeper.doubt();
    before.extend();
    await settle(PAGE_CONFIRM_LIMIT_MS - 6_000);
    expect(state()).toBe('late');
    await reread();
    list.reads.at(-1)!.fail();
    await settle();
    expect(state()).toBe('failed');
    // What is hidden has no limit to give: the error stays one.
    beginPartialRead(queryClient, ['list', 1]).extend();
    await settle(PAGE_CONFIRM_LIMIT_MS);
    expect(state()).toBe('failed');
  });

  it.each(['on screen', 'hidden'])(
    'reads %s data again when its read is cancelled',
    async (place) => {
      const { queryClient, keeper, list, reread, state } = await page();
      keeper.doubt();
      if (place === 'hidden') await settle(PAGE_CONFIRM_LIMIT_MS);
      await reread();
      const asked = list.reads.length;
      // An own change: it cancels the read, then writes.
      await queryClient.cancelQueries({ queryKey: ['list', 1] });
      queryClient.setQueryData(['list', 1], 'changed');
      expect(list.reads).toHaveLength(asked);
      await settle(1);
      expect(list.reads).toHaveLength(asked + 1);
      list.reads.at(-1)!.answer('new');
      await settle();
      expect(state()).toBeNull();
      expect(list.data()).toBe('new');
    },
  );

  it('leaves it to whoever cancels a read to read again, and to nobody in a closed page', async () => {
    const { queryClient, keeper, list, close, reread } = await page();
    keeper.doubt();
    await reread();
    const asked = list.reads.length;
    void queryClient.cancelQueries({ queryKey: ['list', 1] }).then(() => reread());
    await settle(1);
    expect(list.reads).toHaveLength(asked + 1);
    void queryClient.cancelQueries({ queryKey: ['list', 1] }).then(close);
    await settle(1);
    expect(list.reads).toHaveLength(asked + 1);
  });

  it('reads nothing whole for the next person', async () => {
    const { queryClient, keeper, list } = await page();
    keeper.doubt();
    sessionStore.setState({ accessToken: 'first' });
    const read = beginPartialRead(queryClient, ['list', 1]);
    const asked = list.reads.length;
    sessionStore.setState({ accessToken: undefined });
    await read.readWhole();
    await settle();
    expect(list.reads).toHaveLength(asked);
  });

  it('takes no answer and no failure of a read that was asked before the connect', async () => {
    const { keeper, list, reread, state } = await page();
    await reread();
    keeper.doubt();
    list.reads[1]!.answer('asked before');
    await settle(PAGE_CONFIRM_LIMIT_MS);
    expect(state()).toBe('late');
    // Nobody had asked anew: the limit did.
    list.reads[2]!.answer('new');
    await settle();
    expect(state()).toBeNull();
    await reread();
    keeper.doubt();
    list.reads[3]!.fail();
    await settle();
    expect(state()).toBeNull();
  });

  it.each(['answers', 'fails'])(
    'reads all again when a next page that took the place of the reread %s',
    async (outcome) => {
      const queryClient = createQueryClient({ retry: false });
      const keeper = keepUnconfirmedDataOut(queryClient, { covers, keepsData: true });
      const asked: { page: number; end: (isGood: boolean) => void }[] = [];
      const observer = new InfiniteQueryObserver(queryClient, {
        queryKey: ['list', 1],
        initialPageParam: 0,
        getNextPageParam: (_last, all) => all.length,
        queryFn: ({ pageParam }) =>
          new Promise<string>((resolve, reject) => {
            const end = (isGood: boolean) => {
              if (isGood) resolve('page');
              else reject(new Error('unreachable'));
            };
            asked.push({ page: pageParam, end });
          }),
      });
      observer.subscribe(() => undefined);
      asked[0]!.end(true);
      await settle();
      keeper.doubt();
      void observer.fetchNextPage();
      await settle();
      asked[1]!.end(outcome === 'answers');
      await settle();
      const state = () => unconfirmedState(queryClient, ['list', 1]);
      expect(asked.map(({ page }) => page)).toEqual([0, 1, 0]);
      expect(state()).toBeNull();
      asked[2]!.end(false);
      await settle();
      expect(state()).toBe('failed');
    },
  );

  it('hides nothing for a read that fails while there is no connection', async () => {
    const { keeper, list, reread, state } = await page();
    keeper.unheard();
    await reread();
    list.reads[1]!.fail();
    await settle();
    expect([state(), list.data()]).toEqual([null, 'old']);
  });

  it('hides what nobody looks at at once, and reads it when it is opened', async () => {
    const { keeper, list, close, state } = await page();
    close();
    keeper.doubt();
    expect(state()).toBe('late');
    list.open();
    expect(list.reads).toHaveLength(2);
    list.reads[1]!.answer('new');
    await settle();
    expect(state()).toBeNull();
  });

  it('lets a partial read confirm what is on screen, and not what is hidden', async () => {
    const { queryClient, keeper, list, state } = await page();
    keeper.doubt();
    const first = beginPartialRead(queryClient, ['list', 1]);
    expect(first.isInDoubt()).toBe(true);
    // A connect after it began: what it read may be older than that.
    keeper.doubt();
    expect(first.confirm()).toBe(false);
    expect(beginPartialRead(queryClient, ['list', 1]).confirm()).toBe(true);
    await settle(PAGE_CONFIRM_LIMIT_MS);
    expect(state()).toBeNull();

    keeper.doubt();
    const late = beginPartialRead(queryClient, ['list', 1]);
    await settle(PAGE_CONFIRM_LIMIT_MS);
    expect(late.confirm()).toBe(false);
    expect(state()).toBe('late');
    // The reread of the limit is on its way: it is joined.
    void late.readWhole();
    await settle();
    expect(list.reads).toHaveLength(2);
    list.reads[1]!.answer('new');
    await settle();
    expect(state()).toBeNull();
  });

  it.each(Array.from({ length: 60 }, (_, seed) => seed + 1))(
    'never shows what may be unconfirmed for longer than the limit, and loses no live event (seed %i)',
    async (seed) => {
      let random = seed * 6151;
      const below = (n: number) => {
        random = (Math.imul(random, 1103515245) + 12345) & 0x7fffffff;
        return (random >> 8) % n;
      };
      const queryClient = createQueryClient({ retry: false });
      const keeper = keepUnconfirmedDataOut(queryClient, { covers, keepsData: true });
      let connects = 0;
      const list = watch(queryClient, ['list', 1], () => connects);
      let close: (() => void) | undefined = list.open();
      const key = ['list', 1];
      interface Rows {
        connect: number;
        live: number;
      }
      const rows = () => list.data() as Rows | undefined;
      list.reads[0]!.answer({ connect: 0, live: 0 });
      await settle();
      let doubtedAt: number | undefined;
      /** The last connect after which the server has given the data. */
      let proven = 0;
      /** A partial read on its way, and the connect it was asked after. */
      let partial: { read: ReturnType<typeof beginPartialRead>; connect: number } | undefined;

      for (let step = 0; step < 150; step += 1) {
        const act = below(11);
        const last = list.reads.at(-1)!;
        if (act === 0) {
          connects += 1;
          keeper.doubt();
          doubtedAt ??= Date.now();
          if (below(2)) void queryClient.invalidateQueries({ predicate: covers });
        } else if (act === 1) keeper.unheard();
        else if (act === 2 || act === 3) last.answer({ connect: last.connect, live: 0 });
        else if (act === 4) {
          const counts =
            doubtedAt !== undefined &&
            last.connect === connects &&
            list.query().state.fetchStatus === 'fetching' &&
            !last.signal.aborted;
          last.fail();
          await settle();
          if (counts) expect(unconfirmedState(queryClient, key)).toBe('failed');
        } else if (act === 5) {
          const before = rows()!.live;
          const wasHidden = unconfirmedState(queryClient, key);
          queryClient.setQueryData<Rows>(key, (old) => old && { ...old, live: old.live + 1 });
          expect(rows()!.live).toBe(before + 1);
          expect(unconfirmedState(queryClient, key)).toBe(wasHidden);
        } else if (act === 6) {
          if (close) {
            close();
            close = undefined;
          } else close = list.open();
        } else if (act === 7) {
          partial = { read: beginPartialRead(queryClient, key), connect: connects };
        } else if (act === 8 && partial) {
          const wasHidden = unconfirmedState(queryClient, key);
          if (partial.read.confirm() && partial.connect === connects) {
            expect(wasHidden).toBeNull();
            proven = connects;
          }
          partial = undefined;
        } else if (act === 9) {
          const { fetchStatus } = list.query().state;
          const isAsked = doubtedAt !== undefined && last.connect === connects;
          await queryClient.cancelQueries({ queryKey: key });
          await settle(1);
          // The doubt does not hang: another read has taken its place.
          if (close && isAsked && fetchStatus === 'fetching') {
            expect(list.query().state.fetchStatus).toBe('fetching');
            expect(list.reads.at(-1)).not.toBe(last);
          }
        } else await settle(below(PAGE_CONFIRM_LIMIT_MS));
        await settle();

        // What the page has typed text beside never goes.
        expect(rows()).toBeDefined();
        proven = Math.max(proven, rows()!.connect);
        if (proven === connects) doubtedAt = undefined;
        else if (unconfirmedState(queryClient, key) === null) {
          expect(Date.now() - doubtedAt!).toBeLessThan(PAGE_CONFIRM_LIMIT_MS);
        }
      }
      if (!close) list.open();
      await queryClient.cancelQueries({ queryKey: key });
      void list.observer.refetch();
      await settle();
      list.reads.at(-1)!.answer({ connect: connects, live: 0 });
      await settle();
      expect(unconfirmedState(queryClient, key)).toBeNull();
      keeper.stop();
    },
  );
});
