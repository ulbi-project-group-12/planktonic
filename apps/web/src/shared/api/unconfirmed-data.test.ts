import { type Query, type QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from './query-client';
import { CONFIRM_LIMIT_MS, isDataHeldBack, keepUnconfirmedDataOut } from './unconfirmed-data';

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
