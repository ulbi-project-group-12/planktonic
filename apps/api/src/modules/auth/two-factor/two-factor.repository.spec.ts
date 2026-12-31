import { expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import {
  prepareEmailLinkLoginChallenge,
  prepareExternalLoginChallenge,
  preparePasswordLoginChallenge,
} from './login-challenge.js';
import { TwoFactorRepository } from './two-factor.repository.js';

const USER_ID = '019a8f00-0000-7000-8000-000000000004';

/** A repository whose account has this password hash, and the order of its statements. */
function setup(currentHash: string) {
  const order: string[] = [];
  const step = (name: string, result: unknown) =>
    vi.fn(() => {
      order.push(name);
      return Promise.resolve(result);
    });
  const lockUser = step('lock user', [{ password_hash: currentHash }]);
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
  return { repository, order, lockUser };
}

it('locks the user before any challenge row, as a password reset does (UL-811)', async () => {
  const { repository, order, lockUser } = setup('hash');
  const { challenge } = preparePasswordLoginChallenge(USER_ID, 'hash');

  await expect(repository.createLoginChallenge(challenge)).resolves.toBe(true);

  expect(order).toEqual(['lock user', 'delete challenges', 'read challenges', 'create challenge']);
  expect(lockUser).toHaveBeenCalledWith(
    expect.arrayContaining([expect.stringContaining('FOR UPDATE')]),
    USER_ID,
  );
});

it.each([
  ['a password', preparePasswordLoginChallenge(USER_ID, 'hash')],
  ['an emailed link', prepareEmailLinkLoginChallenge(USER_ID)],
  ['a provider', prepareExternalLoginChallenge(USER_ID)],
])('writes no challenge from %s for an account closed meanwhile (UL-565)', async (_name, made) => {
  const { repository, order, lockUser } = setup('hash');
  lockUser.mockImplementation(() => Promise.resolve([]));

  await expect(repository.createLoginChallenge(made.challenge)).resolves.toBe(false);

  expect(order).toEqual([]);
  expect(lockUser).toHaveBeenCalledWith(
    expect.arrayContaining([expect.stringContaining('deactivated_at IS NULL')]),
    USER_ID,
  );
});

it('writes no challenge from a password replaced since it was verified (UL-811)', async () => {
  const { repository, order } = setup('new hash');
  const { challenge } = preparePasswordLoginChallenge(USER_ID, 'old hash');

  await expect(repository.createLoginChallenge(challenge)).resolves.toBe(false);

  expect(order).toEqual(['lock user']);
});

it.each([
  ['an emailed link', prepareEmailLinkLoginChallenge],
  ['a provider', prepareExternalLoginChallenge],
])('compares no password for a sign-in through %s', async (_name, prepare) => {
  const { repository, order } = setup('!');

  await expect(repository.createLoginChallenge(prepare(USER_ID).challenge)).resolves.toBe(true);

  expect(order).toContain('create challenge');
});
