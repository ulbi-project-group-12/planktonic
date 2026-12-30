import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { PushDevicesRepository } from './push-devices.repository.js';

// What the SQL decides is covered by test/integration/push-devices.int-spec.ts; here only what
// follows from its answer.
const DATA = {
  userId: '019a8f00-0000-7000-8000-000000000001',
  sessionId: '019a8f00-0000-7000-8000-000000000002',
  platform: 'ANDROID' as const,
  token: 'fcm-token',
  appVersion: '1.4.0',
  now: new Date('2026-12-10T12:00:00.000Z'),
};
const ROW = {
  id: '019a8f00-0000-7000-8000-000000000003',
  platform: 'ANDROID',
  app_version: '1.4.0',
  created_at: DATA.now,
  last_seen_at: DATA.now,
};

function setup(written: unknown[]) {
  const deleteMany = vi.fn().mockResolvedValue({ count: 0 });
  const tx = {
    // The user row, the session row, then the insert.
    $queryRaw: vi
      .fn()
      .mockResolvedValueOnce([{}])
      .mockResolvedValueOnce([{}])
      .mockResolvedValueOnce(written),
    pushDevice: { deleteMany },
  };
  const prisma = { $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx) };
  return { deleteMany, repository: new PushDevicesRepository(prisma as unknown as PrismaService) };
}

describe('PushDevicesRepository.register', () => {
  it('drops the other tokens of the session once the new one is stored', async () => {
    const { deleteMany, repository } = setup([ROW]);
    await expect(repository.register(DATA)).resolves.toMatchObject({ id: ROW.id });
    expect(deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { sessionId: DATA.sessionId, id: { not: ROW.id } },
    });
  });

  it('drops nothing when the token was not stored (UL-1090)', async () => {
    const { deleteMany, repository } = setup([]);
    await expect(repository.register(DATA)).resolves.toBeNull();
    expect(deleteMany).not.toHaveBeenCalled();
  });
});
