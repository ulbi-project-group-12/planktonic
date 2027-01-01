import { act } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { createQueryClient, getChannelGetByIdQueryKey, keepUnconfirmedDataOut } from '@/shared/api';
import { renderWithApi } from '@/shared/lib/testing';
import { type Unconfirmed, useUnconfirmed } from './unconfirmed';

const SLUG = 'alpha-team';
const CHANNEL = '00000000-0000-7000-8000-000000000001';
const FEED = ['feed', CHANNEL];

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 5)));

it('asks for each unconfirmed part once at every press, and gives a read under way up (UL-1120)', async () => {
  const queryClient = createQueryClient({ retry: false });
  const keeper = keepUnconfirmedDataOut(queryClient, { covers: () => true, keepsData: true });
  const signals: AbortSignal[] = [];
  const readFeed = ({ signal }: { signal: AbortSignal }) => {
    signals.push(signal);
    return new Promise<string>(() => undefined);
  };
  const readChannel = vi.fn(() => Promise.resolve('new'));
  const channelKey = getChannelGetByIdQueryKey(SLUG, CHANNEL);
  queryClient.setQueryDefaults(FEED, { queryFn: readFeed });
  queryClient.setQueryDefaults(channelKey, { queryFn: readChannel });
  queryClient.setQueryData(FEED, 'old');
  queryClient.setQueryData(channelKey, 'old');
  let unconfirmed!: Unconfirmed;
  function Probe() {
    unconfirmed = useUnconfirmed(SLUG, CHANNEL, FEED);
    return null;
  }
  renderWithApi(<Probe />, { queryClient });
  keeper.doubt();
  await settle();
  // No read is under way: what was to confirm them has been cancelled, or has not begun.
  expect(unconfirmed).toMatchObject({ isHidden: true, isFailed: false, isReading: false });
  unconfirmed.retry();
  await settle();
  expect(signals.map(({ aborted }) => aborted)).toEqual([false]);
  expect(readChannel).toHaveBeenCalledOnce();

  // The channel has been confirmed since: only the feed is asked for.
  expect(unconfirmed).toMatchObject({ isHidden: true, isReading: true });
  unconfirmed.retry();
  await settle();
  expect(signals.map(({ aborted }) => aborted)).toEqual([true, false]);
  expect(readChannel).toHaveBeenCalledOnce();
  keeper.stop();
});
