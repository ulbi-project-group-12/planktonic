import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { PushSubscriptionsRepository } from './push-subscriptions.repository.js';

// What the SQL decides is covered by test/integration/push-subscriptions.int-spec.ts; here only
// what follows from its answer.
function setup({ written, live }: { written: number; live: boolean }) {
  const tx = {
    // The user row, the session row, then (nothing written) whether the session is live.
    $queryRaw: vi
      .fn()
      .mockResolvedValueOnce([{}])
      .mockResolvedValueOnce([{}])
      .mockResolvedValueOnce(live ? [{}] : []),
    $executeRaw: vi.fn().mockResolvedValue(written),
  };
  const cleanup = vi.fn().mockResolvedValue(0);
  const prisma = {
    $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
    $executeRaw: cleanup,
  };
  const repository = new PushSubscriptionsRepository(prisma as unknown as PrismaService);
  const save = () =>
    repository.upsert(
      '019a8f00-0000-7000-8000-000000000001',
      '019a8f00-0000-7000-8000-000000000002',
      { endpoint: 'https://push.example/one', keys: { p256dh: 'p', auth: 'a' } },
      null,
    );
  return { save, cleanup };
}

describe('PushSubscriptionsRepository.upsert', () => {
  it('cleans up after a save', async () => {
    const { save, cleanup } = setup({ written: 1, live: true });
    await expect(save()).resolves.toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it('is no error for a live session whose browser a newer sign-in holds (UL-1090)', async () => {
    const { save, cleanup } = setup({ written: 0, live: true });
    await expect(save()).resolves.toBe(true);
    expect(cleanup).not.toHaveBeenCalled();
  });

  it('is false for a session that has ended', async () => {
    const { save, cleanup } = setup({ written: 0, live: false });
    await expect(save()).resolves.toBe(false);
    expect(cleanup).not.toHaveBeenCalled();
  });
});
