import { describe, expect, it, vi } from 'vitest';
import { RegisterResponseSchema } from '@app/contracts';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { RegisterRepository } from './register.repository.js';

const name = "O'Connor";
const email = 'Ada@example.com';
const passwordHash = 'test-hash';
const locale = 'ru';
const verification = {
  id: '019a8f00-0000-7000-8000-000000000006',
  tokenHash: 'token-hash',
  requestIp: '127.0.0.1',
  expiresAt: new Date('2026-01-02T00:00:00Z'),
};

function setup() {
  const $queryRaw = vi.fn();
  const createVerification = vi.fn().mockResolvedValue({});
  // The transaction runs its callback with the transactional client the test controls.
  const $transaction = vi.fn((run: (tx: unknown) => Promise<unknown>) =>
    run({ $queryRaw, emailVerification: { create: createVerification } }),
  );
  const repository = new RegisterRepository({ $transaction } as unknown as PrismaService);
  return { repository, $queryRaw, createVerification, $transaction };
}

describe('RegisterRepository.create', () => {
  it('uses bound parameters and returns the public user from the insert', async () => {
    const { repository, $queryRaw } = setup();
    const user = { id: '019a8f00-0000-7000-8000-000000000004', name, email };
    $queryRaw.mockResolvedValue([user]);

    const result = await repository.create(name, email, passwordHash, locale, null);

    expect(result).toEqual(user);
    expect(RegisterResponseSchema.safeParse(result).success).toBe(true);
    const sql = expect.arrayContaining([
      expect.stringContaining('INSERT INTO users (name, email, password_hash, locale)'),
      expect.stringContaining('ON CONFLICT (lower(email)) DO NOTHING'),
      expect.stringContaining('RETURNING id, name, email'),
    ]) as TemplateStringsArray;
    expect($queryRaw).toHaveBeenCalledExactlyOnceWith(sql, name, email, passwordHash, locale);
  });

  it('writes the first confirmation token for the new account in the same transaction', async () => {
    const { repository, $queryRaw, createVerification } = setup();
    const user = { id: '019a8f00-0000-7000-8000-000000000004', name, email };
    $queryRaw.mockResolvedValue([user]);

    const result = await repository.create(name, email, passwordHash, locale, verification);

    expect(result).toEqual(user);
    expect(createVerification).toHaveBeenCalledExactlyOnceWith({
      data: { ...verification, userId: user.id },
    });
  });

  it('returns null when the insert skips a conflicting email and writes no token', async () => {
    const { repository, $queryRaw, createVerification } = setup();
    $queryRaw.mockResolvedValue([]);

    await expect(
      repository.create(name, email, passwordHash, locale, verification),
    ).resolves.toBeNull();
    expect($queryRaw).toHaveBeenCalledTimes(1);
    expect(createVerification).not.toHaveBeenCalled();
  });

  it('propagates other database errors', async () => {
    const { repository, $queryRaw } = setup();
    const failure = new Error('connection lost');
    $queryRaw.mockRejectedValue(failure);

    await expect(repository.create(name, email, passwordHash, locale, null)).rejects.toBe(failure);
  });
});
