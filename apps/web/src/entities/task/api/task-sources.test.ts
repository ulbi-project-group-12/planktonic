import { type QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createQueryClient } from '@/shared/api';
import { refreshTaskSources } from './task-sources';

const LOST = '0198e99f-5b4d-7b3f-b58f-0e675c876e01';
const OTHER = '0198e99f-5b4d-7b3f-b58f-0e675c876e02';
const keyOf = (number: number) => [
  `/api/workspaces/alpha/projects/WEB/tasks/WEB-${String(number)}`,
];
const taskOf = (channelId: string, version = 1) => ({
  version,
  sourceMessage: { messageId: channelId, channelId, channelReadable: true },
  thread: { readable: true, rootId: channelId, channelId },
});

/** An open card. The answers are given by hand, in the order the task was asked for. */
function openCard(queryClient: QueryClient, number: number) {
  const answers: ((task: object) => void)[] = [];
  const queryFn = vi.fn(
    // Reads the signal, as the real one: a cancelled read is dropped.
    ({ signal }: { signal: AbortSignal }) =>
      new Promise<object>((resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
        answers.push(resolve);
      }),
  );
  const card = new QueryObserver(queryClient, {
    queryKey: keyOf(number),
    queryFn,
    staleTime: Infinity,
  });
  onTestFinished(card.subscribe(() => undefined));
  return { queryFn, answers };
}

describe('refreshTaskSources', () => {
  it('reads a task of the channel again and leaves it as it is, not one of another channel', () => {
    const queryClient = createQueryClient({ retry: false });
    queryClient.setQueryData(keyOf(1), taskOf(LOST));
    queryClient.setQueryData(keyOf(2), taskOf(OTHER));
    const lost = openCard(queryClient, 1);
    const other = openCard(queryClient, 2);
    const done = refreshTaskSources(queryClient, [LOST]);
    return vi
      .waitFor(() => {
        expect(lost.queryFn).toHaveBeenCalledTimes(1);
      })
      .then(async () => {
        expect(queryClient.getQueryData(keyOf(1))).toEqual(taskOf(LOST));
        lost.answers[0]!(taskOf(LOST, 2));
        await done;
        expect(other.queryFn).not.toHaveBeenCalled();
      });
  });

  it('replaces a first read on its way: its answer may be from before the loss', async () => {
    const queryClient = createQueryClient({ retry: false });
    const card = openCard(queryClient, 1);
    expect(card.answers).toHaveLength(1);
    void refreshTaskSources(queryClient, [LOST]);
    card.answers[0]!(taskOf(LOST));
    await vi.waitFor(() => {
      expect(card.answers).toHaveLength(2);
    });
    expect(queryClient.getQueryData(keyOf(1))).toBeUndefined();
    card.answers[1]!(taskOf(LOST, 2));
    await vi.waitFor(() => {
      expect(queryClient.getQueryData(keyOf(1))).toEqual(taskOf(LOST, 2));
    });
    expect(card.queryFn).toHaveBeenCalledTimes(2);
  });
});
