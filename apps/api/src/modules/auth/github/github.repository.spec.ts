import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { testPermit } from '../registration-policy.testing.js';
import { GithubAccountTakenError, GithubOAuthRepository } from './github.repository.js';

describe('GithubOAuthRepository.createUserWithLink', () => {
  it('translates a provider-account unique race into the domain error', async () => {
    const uniqueViolation = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: 'test',
    });
    const create = vi.fn(() => Promise.reject(uniqueViolation));
    const $transaction = vi.fn((operation: (tx: unknown) => Promise<unknown>) =>
      operation({
        $queryRaw: vi.fn(() => Promise.resolve([{ id: 'new-user-id' }])),
        externalAccount: { create },
      }),
    );
    const repository = new GithubOAuthRepository({ $transaction } as unknown as PrismaService);

    await expect(
      repository.createUserWithLink({
        name: 'octocat',
        permit: await testPermit('octocat@example.com'),
        locale: 'en',
        providerAccountId: '42',
        providerLogin: 'octocat',
      }),
    ).rejects.toBeInstanceOf(GithubAccountTakenError);
  });
});
