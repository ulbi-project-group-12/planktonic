import { expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { EmailLinkRepository } from './email-link.repository.js';

const USER_ID = '019a8f00-0000-7000-8000-000000000004';

function setup(active: boolean) {
  const signInLink = {
    updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    create: vi.fn().mockResolvedValue({}),
  };
  const tx = { $queryRaw: vi.fn().mockResolvedValue(active ? [{ id: USER_ID }] : []), signInLink };
  const prisma = { $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx) };
  return { tx, repository: new EmailLinkRepository(prisma as unknown as PrismaService) };
}

it.each([true, false])('stores a sign-in link only for an open account: %s', async (active) => {
  const { tx, repository } = setup(active);

  await expect(repository.replaceLiveLink({ userId: USER_ID } as never, new Date())).resolves.toBe(
    active,
  );

  expect(tx.$queryRaw).toHaveBeenCalledExactlyOnceWith(
    expect.arrayContaining([expect.stringContaining('deactivated_at IS NULL FOR UPDATE')]),
    USER_ID,
  );
  expect(tx.signInLink.create).toHaveBeenCalledTimes(active ? 1 : 0);
});

it('spends no link of an account closed meanwhile', async () => {
  const { tx, repository } = setup(false);

  await expect(
    repository.claim('link', { userId: USER_ID } as never, 'en', {} as never),
  ).resolves.toBeNull();

  expect(tx.$queryRaw).toHaveBeenCalledOnce();
});
