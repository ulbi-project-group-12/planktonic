import { describe, expect, it, vi } from 'vitest';
import { RegisterResponseSchema } from '@app/contracts';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { testPermit } from '../registration-policy.testing.js';
import { RegisterRepository } from './register.repository.js';

const name = "O'Connor";
const email = 'Ada@example.com';
const passwordHash = 'test-hash';
const locale = 'ru';

function setup() {
  const $queryRaw = vi.fn();
  const createMany = vi.fn().mockResolvedValue({ count: 2 });
  const $transaction = (run: (tx: unknown) => Promise<unknown>) =>
    run({ $queryRaw, userConsent: { createMany } });
  const repository = new RegisterRepository({ $transaction } as unknown as PrismaService);
  return { repository, $queryRaw, createMany };
}

describe('RegisterRepository.create', () => {
  it('uses bound parameters and returns the public user from the insert', async () => {
    const { repository, $queryRaw, createMany } = setup();
    const user = { id: '019a8f00-0000-7000-8000-000000000004', name, email };
    $queryRaw.mockResolvedValue([user]);

    const result = await repository.create(name, await testPermit(email), passwordHash, locale);

    expect(result).toEqual(user);
    expect(RegisterResponseSchema.safeParse(result).success).toBe(true);
    const sql = expect.arrayContaining([
      expect.stringContaining('INSERT INTO users (name, email, password_hash, locale)'),
      expect.stringContaining('ON CONFLICT (lower(email)) DO NOTHING'),
      expect.stringContaining('RETURNING id, name, email'),
    ]) as TemplateStringsArray;
    expect($queryRaw).toHaveBeenCalledExactlyOnceWith(sql, name, email, passwordHash, locale);
    expect(createMany).not.toHaveBeenCalled();
  });

  it('stores the accepted versions for the new user, and none on a conflict (UL-759)', async () => {
    const { repository, $queryRaw, createMany } = setup();
    const consent = { privacyPolicyVersion: 'p1', termsVersion: 't1' };
    $queryRaw.mockResolvedValueOnce([{ id: 'new-user', name, email }]);

    await repository.create(name, await testPermit(email), passwordHash, locale, consent);

    const row = { userId: 'new-user', source: 'REGISTER_EMAIL', locale };
    expect(createMany).toHaveBeenCalledExactlyOnceWith({
      data: [
        { ...row, kind: 'PRIVACY_POLICY', version: 'p1' },
        { ...row, kind: 'TERMS', version: 't1' },
      ],
    });

    $queryRaw.mockResolvedValueOnce([]);
    await expect(
      repository.create(name, await testPermit(email), passwordHash, locale, consent),
    ).resolves.toBeNull();
    expect(createMany).toHaveBeenCalledOnce();
  });

  it('returns null when the insert skips a conflicting email', async () => {
    const { repository, $queryRaw } = setup();
    $queryRaw.mockResolvedValue([]);

    await expect(
      repository.create(name, await testPermit(email), passwordHash, locale),
    ).resolves.toBeNull();
    expect($queryRaw).toHaveBeenCalledTimes(1);
  });

  it('propagates other database errors', async () => {
    const { repository, $queryRaw } = setup();
    const failure = new Error('connection lost');
    $queryRaw.mockRejectedValue(failure);

    await expect(
      repository.create(name, await testPermit(email), passwordHash, locale),
    ).rejects.toBe(failure);
  });
});
