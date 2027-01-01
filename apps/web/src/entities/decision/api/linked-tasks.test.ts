import { QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createQueryClient,
  getDecisionListQueryKey,
  getTaskListDecisionsQueryKey,
} from '@/shared/api';
import {
  CONFIRM_LINKS_LIMIT_MS,
  doubtDecisionLinks,
  dropDecisionLinksOfProject,
} from './linked-tasks';

const LOG = getDecisionListQueryKey('team', 'WEB');
const CARD = getTaskListDecisionsQueryKey('team', 'WEB', 'WEB-1');
const OTHER = getDecisionListQueryKey('team', 'OPS');
const log = (title: string) => [{ id: 'd1', tasks: [{ key: 'WEB-1', title, status: 'TODO' }] }];
const stripped = [{ id: 'd1', tasks: [] }];

/** A read on screen, answered by hand. */
function mounted(queryClient: ReturnType<typeof createQueryClient>, queryKey: readonly string[]) {
  const reads: { answer: (value: unknown) => void; fail: () => void }[] = [];
  const observer = new QueryObserver(queryClient, {
    queryKey,
    queryFn: () =>
      new Promise<unknown>((answer, reject) => {
        reads.push({
          answer,
          fail: () => {
            reject(new Error('down'));
          },
        });
      }),
  });
  const stop = observer.subscribe(() => undefined);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    stop,
    data: () => queryClient.getQueryData(queryKey),
    ask: async () => {
      void queryClient.refetchQueries({ queryKey });
      await settle();
    },
    answer: async (value: unknown) => {
      reads.at(-1)!.answer(value);
      await settle();
    },
    fail: async () => {
      reads.at(-1)!.fail();
      await settle();
    },
  };
}

async function loaded() {
  const queryClient = createQueryClient({ retry: false });
  const decisions = mounted(queryClient, LOG);
  const card = mounted(queryClient, CARD);
  const other = mounted(queryClient, OTHER);
  await decisions.answer(log('Secret'));
  await card.answer([{ id: 'd1', title: 'Secret decision', status: 'ACCEPTED' }]);
  await other.answer(log('Of another project'));
  return { queryClient, decisions, card, other };
}

describe('the linked titles after a connect (UL-380)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stay while they are read again, and go with an answer', async () => {
    const { queryClient, decisions, card } = await loaded();
    doubtDecisionLinks(queryClient);
    expect(decisions.data()).toEqual(log('Secret'));
    await decisions.ask();
    await decisions.answer(log('Fresh'));
    expect(decisions.data()).toEqual(log('Fresh'));

    // Confirmed: a later failure that no connect asked for keeps them.
    await decisions.ask();
    await decisions.fail();
    expect(decisions.data()).toEqual(log('Fresh'));
    card.stop();
  });

  it('leave when the read fails, and nothing of the page brings them back', async () => {
    const { queryClient, decisions, card } = await loaded();
    doubtDecisionLinks(queryClient);
    await decisions.ask();
    await decisions.fail();
    await card.ask();
    await card.fail();
    expect(decisions.data()).toEqual(stripped);
    expect(card.data()).toBeUndefined();

    // A rollback of a change writes them back.
    queryClient.setQueryData(LOG, log('Secret'));
    expect(decisions.data()).toEqual(stripped);
    // A cancelled read restores what was saved for it.
    await decisions.ask();
    queryClient.setQueryData(LOG, log('Secret'));
    await queryClient.cancelQueries({ queryKey: LOG });
    expect(decisions.data()).toEqual(stripped);

    await decisions.ask();
    await decisions.answer(log('Fresh'));
    expect(decisions.data()).toEqual(log('Fresh'));
  });

  it('wait for a slow read two seconds at most', async () => {
    const { queryClient, decisions, card } = await loaded();
    vi.useFakeTimers();
    doubtDecisionLinks(queryClient);
    vi.advanceTimersByTime(CONFIRM_LINKS_LIMIT_MS - 1);
    expect(decisions.data()).toEqual(log('Secret'));
    vi.advanceTimersByTime(1);
    expect(decisions.data()).toEqual(stripped);
    expect(card.data()).toBeUndefined();
  });

  it('give a second connect its own two seconds', async () => {
    const { queryClient, decisions, card } = await loaded();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    doubtDecisionLinks(queryClient);
    // The log is confirmed at once, and the next connect comes a second later.
    for (const step of [() => decisions.ask(), () => decisions.answer(log('Secret'))]) {
      const done = step();
      await vi.advanceTimersByTimeAsync(0);
      await done;
    }
    vi.advanceTimersByTime(1_000);
    doubtDecisionLinks(queryClient);
    vi.advanceTimersByTime(CONFIRM_LINKS_LIMIT_MS - 1_000);
    expect(decisions.data()).toEqual(log('Secret'));
    // The card was never confirmed: the first limit holds for it.
    expect(card.data()).toBeUndefined();
    vi.advanceTimersByTime(1_000);
    expect(decisions.data()).toEqual(stripped);
  });

  it('leave at once with the membership of their project, and of no other', async () => {
    const { queryClient, decisions, card, other } = await loaded();
    dropDecisionLinksOfProject(queryClient, { workspaceSlug: 'team', projectKey: 'WEB' });
    expect(decisions.data()).toEqual(stripped);
    expect(card.data()).toBeUndefined();
    expect(other.data()).toEqual(log('Of another project'));
  });
});
