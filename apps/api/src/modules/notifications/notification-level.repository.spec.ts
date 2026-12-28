import { describe, expect, it, vi } from 'vitest';
import type { Prisma } from '../../generated/prisma/client.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { NotificationLevelRepository } from './notification-level.repository.js';

const CHANNEL = '0193b3a0-7c1e-7000-8000-000000000011';
const PROJECT = '0193b3a0-7c1e-7000-8000-000000000012';
const USERS = ['ann', 'bob', 'cat', 'dan'];

const own = { scopeType: 'CHANNEL', scopeId: CHANNEL };
const project = { scopeType: 'PROJECT', scopeId: PROJECT };

function setup(projectId: string | null) {
  const findPrefs = vi.fn().mockResolvedValue([
    { userId: 'ann', scopeType: 'PROJECT', level: 'NONE' },
    { userId: 'bob', scopeType: 'PROJECT', level: 'NONE' },
    { userId: 'bob', scopeType: 'CHANNEL', level: 'ALL' },
    { userId: 'cat', scopeType: 'CHANNEL', level: 'MENTIONS' },
  ]);
  const client = {
    channel: { findUnique: vi.fn().mockResolvedValue({ projectId }) },
    notificationPref: { findMany: findPrefs },
  } as unknown as Prisma.TransactionClient;
  // Everything must go through the caller's transaction: the service itself has no tables here.
  return { repository: new NotificationLevelRepository({} as PrismaService), client, findPrefs };
}

describe('NotificationLevelRepository.findMany (UL-349)', () => {
  it('gives the level that applies; who set nothing is not in the map', async () => {
    const { repository, client, findPrefs } = setup(PROJECT);

    const levels = await repository.findMany(USERS, CHANNEL, client);

    expect([...levels]).toEqual([
      ['ann', 'NONE'],
      ['bob', 'ALL'],
      ['cat', 'MENTIONS'],
    ]);
    expect(findPrefs).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: { userId: { in: USERS }, OR: [own, project] } }),
    );
  });

  it('asks for no project level in a direct message', async () => {
    const { repository, client, findPrefs } = setup(null);

    await repository.findMany(USERS, CHANNEL, client);

    expect(findPrefs).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: { userId: { in: USERS }, OR: [own] } }),
    );
  });
});
