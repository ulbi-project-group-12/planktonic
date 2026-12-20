import { expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { preparePasswordLoginChallenge } from './login-challenge.js';
import { TwoFactorRepository } from './two-factor.repository.js';

const USER_ID = '019a8f00-0000-7000-8000-000000000004';

it('locks the user before any challenge row, as a password reset does (UL-811)', async () => {
  const order: string[] = [];
  const step = (name: string, result: unknown) =>
    vi.fn(() => {
      order.push(name);
      return Promise.resolve(result);
    });
  const lockUser = step('lock user', [{ id: USER_ID }]);
  const tx = {
    $queryRaw: lockUser,
    twoFactorLoginChallenge: {
      deleteMany: step('delete challenges', { count: 1 }),
      findMany: step('read challenges', []),
      create: step('create challenge', {}),
    },
  };
  const prisma = { $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx) };
  const repository = new TwoFactorRepository(prisma as unknown as PrismaService);

  await repository.createLoginChallenge(preparePasswordLoginChallenge(USER_ID, 'hash').challenge);

  expect(order).toEqual(['lock user', 'delete challenges', 'read challenges', 'create challenge']);
  expect(lockUser).toHaveBeenCalledWith(
    expect.arrayContaining([expect.stringContaining('FOR UPDATE')]),
    USER_ID,
  );
});
