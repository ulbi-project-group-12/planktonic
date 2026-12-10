import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { disconnectWhenCloseFails } from './queue-shutdown.js';

function fakeQueue(close: () => Promise<void>) {
  const client = { disconnect: vi.fn() };
  const queue = {
    close: vi.fn(close),
    getBackend: () => ({ client: Promise.resolve(client) }),
  };
  return { queue: queue as unknown as Queue, client };
}

describe('disconnectWhenCloseFails', () => {
  it('keeps the regular close while Redis answers', async () => {
    const { queue, client } = fakeQueue(() => Promise.resolve());
    const onFailure = vi.fn();
    disconnectWhenCloseFails(queue, onFailure);

    await expect(queue.close()).resolves.toBeUndefined();
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('disconnects instead of failing when QUIT is rejected on a lost Redis', async () => {
    const lost = new Error("Stream isn't writeable and enableOfflineQueue options is false");
    const { queue, client } = fakeQueue(() => Promise.reject(lost));
    const onFailure = vi.fn();
    disconnectWhenCloseFails(queue, onFailure);

    await expect(queue.close()).resolves.toBeUndefined();
    expect(client.disconnect).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledWith(lost);
  });
});
