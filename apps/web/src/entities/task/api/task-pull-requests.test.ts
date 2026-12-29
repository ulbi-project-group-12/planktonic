import { type InfiniteData, InfiniteQueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { ListTaskEventsResponse } from '@app/contracts';
import { createQueryClient, getTaskListEventsQueryKey } from '@/shared/api';
import { dropTaskPullRequests } from './task-pull-requests';

const page = (title: string | null): ListTaskEventsResponse => ({
  events: [
    {
      id: '2',
      kind: 'STATUS',
      actorType: 'GITHUB',
      actor: null,
      deliveryId: null,
      before: 'To do',
      after: 'Review',
      createdAt: '2026-12-03T09:00:00.000Z',
      pullRequest:
        title === null ? null : { number: 12, title, url: 'https://github.com/acme/web/pull/12' },
    },
  ],
  nextCursor: null,
});

/** An open history whose server answers when the test says so. */
function openHistory(project = 'WEB') {
  const client = createQueryClient({ retry: false });
  const answers: ((answer: ListTaskEventsResponse) => void)[] = [];
  const queryKey = getTaskListEventsQueryKey('acme', project, `${project}-1`);
  const observer = new InfiniteQueryObserver(client, {
    queryKey,
    queryFn: () => new Promise<ListTaskEventsResponse>((resolve) => answers.push(resolve)),
    initialPageParam: null as string | null,
    getNextPageParam: () => null,
    staleTime: Infinity,
  });
  const close = observer.subscribe(() => undefined);
  const shown = () =>
    client
      .getQueryData<InfiniteData<ListTaskEventsResponse>>(queryKey)
      ?.pages[0]?.events.map((event) => event.pullRequest?.title ?? null);
  return { client, answers, observer, close, shown };
}

const WEB = { workspaceSlug: 'acme', projectKey: 'WEB' };

describe('the pull requests of a history when the repository may be lost (UL-329)', () => {
  it('leave the loaded rows at once and come back only with a read asked later', async () => {
    const { client, answers, observer, close, shown } = openHistory();
    answers[0]!(page('Before'));
    await expect.poll(shown).toEqual(['Before']);
    // A read that was asked before the loss is still on its way.
    void observer.refetch();
    await expect.poll(() => answers.length).toBe(2);

    void dropTaskPullRequests(client, WEB);
    await expect.poll(shown).toEqual([null]);
    answers[1]!(page('Asked before'));
    await expect.poll(() => answers.length).toBe(3);
    expect(shown()).toEqual([null]);

    answers[2]!(page('Asked after'));
    await expect.poll(shown).toEqual(['Asked after']);
    close();
  });

  it('stay in the history of another project', async () => {
    const { client, answers, close, shown } = openHistory('OPS');
    answers[0]!(page('Kept'));
    await expect.poll(shown).toEqual(['Kept']);

    await dropTaskPullRequests(client, WEB);

    expect(shown()).toEqual(['Kept']);
    expect(answers).toHaveLength(1);
    close();
  });

  it('leave a history that was still loading to read again', async () => {
    const { client, answers, close, shown } = openHistory();
    void dropTaskPullRequests(client, WEB);
    await expect.poll(() => answers.length).toBe(2);
    answers[0]!(page('Asked before'));
    answers[1]!(page(null));
    await expect.poll(shown).toEqual([null]);
    close();
  });
});
