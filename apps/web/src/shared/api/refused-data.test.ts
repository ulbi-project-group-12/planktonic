import { QueryObserver } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './http-client';
import { createQueryClient } from './query-client';
import { keepRefusedDataOut, type RefusalRule } from './refused-data';

const rule: RefusalRule = {
  covers: (query) => query.queryKey[0] === '/thing',
  refuses: (error) => error instanceof ApiError && error.status === 404,
};
const KEY = ['/thing'];
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

function setup() {
  const queryClient = createQueryClient({ retry: false });
  const answers: number[] = [];
  const queryFn = () => {
    const status = answers.shift() ?? 200;
    return status === 200
      ? Promise.resolve('secret')
      : Promise.reject(new ApiError(status, { statusCode: status }));
  };
  const observer = new QueryObserver(queryClient, { queryKey: KEY, queryFn });
  const read = async (status: number) => {
    answers.push(status);
    await queryClient.refetchQueries({ queryKey: KEY });
    await flush();
  };
  const open = async () => {
    const stop = observer.subscribe(() => undefined);
    await flush();
    return stop;
  };
  return { queryClient, read, open, data: () => queryClient.getQueryData(KEY) };
}

describe('keepRefusedDataOut', () => {
  it('keeps refused data out until a read succeeds, also against a write of the page', async () => {
    const { queryClient, read, open, data } = setup();
    keepRefusedDataOut(queryClient, rule);
    const stop = await open();

    await read(404);
    expect(data()).toBeUndefined();
    queryClient.setQueryData(KEY, 'optimistic');
    await flush();
    expect(data()).toBeUndefined();
    await read(500);
    expect(data()).toBeUndefined();
    await read(200);
    expect(data()).toBe('secret');
    // Let go: a later failure that is no refusal keeps the data again.
    await read(500);
    expect(data()).toBe('secret');
    stop();
  });

  it('leaves writes and other failures alone without a refusal', async () => {
    const { queryClient, read, open, data } = setup();
    keepRefusedDataOut(queryClient, rule);
    const stop = await open();

    queryClient.setQueryData(KEY, 'optimistic');
    await flush();
    await read(500);
    expect(data()).toBe('optimistic');
    stop();
  });

  it('applies to a refusal answered before the rule was added', async () => {
    const { queryClient, read, open, data } = setup();
    const stop = await open();
    await read(404);
    expect(data()).toBe('secret');

    keepRefusedDataOut(queryClient, rule);
    expect(data()).toBeUndefined();
    stop();
  });

  it('drops what a cancelled read restores after a write of the page', async () => {
    const { queryClient, read, open, data } = setup();
    keepRefusedDataOut(queryClient, rule);
    const stop = await open();
    await read(404);
    const query = queryClient.getQueryCache().find({ queryKey: KEY })!;

    void query
      .fetch({ queryKey: KEY, retry: false, queryFn: () => new Promise(() => undefined) })
      .catch(() => undefined);
    queryClient.setQueryData(KEY, 'optimistic');
    await queryClient.cancelQueries({ queryKey: KEY });

    expect(data()).toBeUndefined();
    stop();
  });

  it('forgets its refusals when the last rule is gone', async () => {
    const { queryClient, read, open, data } = setup();
    const remove = keepRefusedDataOut(queryClient, rule);
    const stop = await open();
    await read(404);
    remove();
    await read(200);

    keepRefusedDataOut(queryClient, rule);
    await read(500);

    expect(data()).toBe('secret');
    stop();
  });

  it('subscribes once per client and lets go with the last rule', () => {
    const { queryClient } = setup();
    const cache = queryClient.getQueryCache();
    const stopped = vi.fn();
    const subscribe = vi.spyOn(cache, 'subscribe').mockReturnValue(stopped);
    const other: RefusalRule = { ...rule };

    const first = keepRefusedDataOut(queryClient, rule);
    keepRefusedDataOut(queryClient, rule);
    const second = keepRefusedDataOut(queryClient, other);
    expect(subscribe).toHaveBeenCalledTimes(1);
    first();
    expect(stopped).not.toHaveBeenCalled();
    second();
    expect(stopped).toHaveBeenCalledTimes(1);
  });
});
