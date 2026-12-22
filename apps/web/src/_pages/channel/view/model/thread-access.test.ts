import { QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { applyChannelRemoved } from '@/entities/channel';
import { createQueryClient } from '@/shared/api';
import { threadQueryKey } from './thread';

const LOST = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e5f';
const KEPT = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e60';
const ROOT = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e70';
const OTHER_ROOT = '0190f5a2-7c1e-7b3a-9f4d-2a6b8c1d0e71';

// `entities/channel` matches the key by its shape: this test breaks when the shape changes.
describe('the threads of a lost channel (UL-854)', () => {
  it('leave the cache, open or closed; those of other channels stay', async () => {
    const queryClient = createQueryClient({ retry: false });
    const open = threadQueryKey(LOST, ROOT);
    const closed = threadQueryKey(LOST.toUpperCase(), OTHER_ROOT);
    const kept = threadQueryKey(KEPT, ROOT);
    for (const key of [open, closed, kept]) queryClient.setQueryData(key, { cached: true });
    const stop = new QueryObserver(queryClient, {
      queryKey: open,
      queryFn: () => Promise.reject(new Error('not expected')),
      staleTime: Infinity,
    }).subscribe(() => undefined);

    await applyChannelRemoved(queryClient, { channelIds: [LOST] });

    expect(queryClient.getQueryState(open)).toBeUndefined();
    expect(queryClient.getQueryState(closed)).toBeUndefined();
    expect(queryClient.getQueryData(kept)).toEqual({ cached: true });
    stop();
  });
});
