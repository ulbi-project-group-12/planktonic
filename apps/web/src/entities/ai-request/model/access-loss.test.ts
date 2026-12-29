import { QueryObserver } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import { type AiRequest, createQueryClient, getAiRequestGetQueryKey } from '@/shared/api';
import { AI_REQUEST_MOCK_ID as ID, aiRequestMock } from '@/shared/api-mocks';
import { dropAiAnswers, dropUnconfirmedAnswer, isAiAnswerRead } from './access-loss';

const queryKey = getAiRequestGetQueryKey(ID);

/** A question on screen with this state, whose next reads answer in turn. */
function onScreen(state: 'running' | 'done') {
  const queryClient = createQueryClient({ retry: false });
  queryClient.setQueryData(queryKey, aiRequestMock(state));
  const answers: ((request: AiRequest) => void)[] = [];
  const observer = new QueryObserver<AiRequest>(queryClient, {
    queryKey,
    staleTime: Infinity,
    queryFn: () => new Promise((resolve) => answers.push(resolve)),
  });
  observer.subscribe(() => undefined);
  const data = () => queryClient.getQueryData<AiRequest>(queryKey);
  const isRead = () => {
    const query = queryClient.getQueryCache().find({ queryKey });
    return query !== undefined && isAiAnswerRead(query);
  };
  return { queryClient, answers, data, isRead };
}

it('keeps the state of a question under way, but not a read that may end it', async () => {
  const { queryClient, answers, data } = onScreen('running');
  void queryClient.refetchQueries({ queryKey });
  const dropped = dropAiAnswers(queryClient);
  expect(data()?.status).toBe('RUNNING');
  expect(answers).toHaveLength(2);

  answers[0]?.(aiRequestMock('done'));
  await Promise.resolve();
  expect(data()?.status).toBe('RUNNING');
  answers[1]?.(aiRequestMock('hidden'));
  await dropped;
  expect(data()).toMatchObject({ status: 'DONE', result: null });
});

it('reads again after missed events what has ended or may end with the read under way', () => {
  expect(onScreen('done').isRead()).toBe(true);
  const running = onScreen('running');
  expect(running.isRead()).toBe(false);
  void running.queryClient.refetchQueries({ queryKey });
  expect(running.isRead()).toBe(true);
});

it('drops an answer only after a failed read, for good and with the read under way', async () => {
  const { queryClient, answers, data } = onScreen('done');
  dropUnconfirmedAnswer(queryClient, ID);
  expect(data()?.result).toBeTruthy();

  const query = queryClient.getQueryCache().find({ queryKey });
  const error = new Error('offline');
  query?.setState({ status: 'error', error });
  void queryClient.refetchQueries({ queryKey }).catch(() => undefined);
  expect(answers).toHaveLength(1);
  dropUnconfirmedAnswer(queryClient, ID);
  expect(data()).toBeUndefined();
  // The error stays, with the wait of a 429 that the next catch-up looks for; nothing is read now.
  expect(query?.state).toMatchObject({ status: 'error', error, fetchStatus: 'idle' });
  answers[0]?.(aiRequestMock('done'));
  await queryClient.cancelQueries({ queryKey });
  expect(data()).toBeUndefined();

  const read = queryClient.refetchQueries({ queryKey });
  answers[1]?.(aiRequestMock('done'));
  await read;
  expect(data()?.result).toBeTruthy();
});
