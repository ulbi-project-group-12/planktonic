import { act, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { TaskResponse } from '@app/contracts';
import { createQueryClient, taskGetByKey } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { dropTaskSources, useIsTaskSourceUnconfirmed } from './task-sources';
import { taskKeys, useTask } from './tasks';

vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/shared/api')>()),
  taskGetByKey: vi.fn(),
}));

const CHANNEL = '0198e99f-5b4d-7b3f-b58f-0e675c876e01';
const KEY = taskKeys.detail('alpha', 'WEB', 'WEB-1');
const task = {
  version: 1,
  thread: { readable: true, rootId: CHANNEL, channelId: CHANNEL },
} as TaskResponse;

function Card() {
  useTask('alpha', 'WEB', 'WEB-1');
  return <p>{useIsTaskSourceUnconfirmed(KEY) ? 'unconfirmed' : 'known'}</p>;
}

it('takes no word from a read that was cancelled, although its answer is there', async () => {
  const answers: { resolve: (read: TaskResponse) => void; reject: (error: Error) => void }[] = [];
  // Does not mind the signal: the answer was there just before the cancel.
  vi.mocked(taskGetByKey).mockImplementation(
    () =>
      new Promise((resolve, reject) => {
        answers.push({ resolve, reject });
      }),
  );
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(KEY, task);
  renderWithApi(<Card />, { queryClient });
  void queryClient.invalidateQueries({ queryKey: KEY });
  await vi.waitFor(() => {
    expect(answers.length).toBeGreaterThan(0);
  });
  const early = answers.length;
  await act(async () => {
    void dropTaskSources(queryClient, [CHANNEL]);
    for (const { resolve } of answers) resolve(task);
    await vi.waitFor(() => {
      expect(answers.length).toBeGreaterThan(early);
    });
    answers.at(-1)!.reject(new Error('failed'));
  });
  expect(await screen.findByText('unconfirmed')).toBeInTheDocument();
});
