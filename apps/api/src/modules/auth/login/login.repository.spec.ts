import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../core/prisma/prisma.service.js';
import { LoginRepository } from './login.repository.js';

const email = "Ada.O'Connor@example.com";

function setup() {
  const $queryRaw = vi.fn();
  const repository = new LoginRepository({ $queryRaw } as unknown as PrismaService);
  return { repository, $queryRaw };
}

describe('LoginRepository.findByEmail', () => {
  it('binds the email and selects the credentials, and whether the account is deactivated', async () => {
    const { repository, $queryRaw } = setup();
    const user = { id: 'user-id', passwordHash: 'test-hash', deactivatedAt: null };
    $queryRaw.mockResolvedValue([user]);

    await expect(repository.findByEmail(email)).resolves.toEqual(user);

    const sql = $queryRaw.mock.calls[0]?.[0] as TemplateStringsArray;
    expect($queryRaw).toHaveBeenCalledExactlyOnceWith(sql, email);
    expect(sql.join('?')).toContain('WHERE lower(email) = lower(?)');
    expect(sql.join('?')).toContain('deactivated_at AS "deactivatedAt"');
  });

  it('returns null when no account matches', async () => {
    const { repository, $queryRaw } = setup();
    $queryRaw.mockResolvedValue([]);

    await expect(repository.findByEmail(email)).resolves.toBeNull();
  });
});
