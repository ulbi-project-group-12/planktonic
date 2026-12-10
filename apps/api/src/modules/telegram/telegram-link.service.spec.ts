import { createHash } from 'node:crypto';
import { TELEGRAM_LINK_TOKEN_PATTERN } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { RedeemResult, TelegramLinkRepository } from './telegram-link.repository.js';
import { TelegramLinkService } from './telegram-link.service.js';

const NOW = new Date('2026-12-10T12:00:00.000Z');
const USER = '019a8f00-0000-7000-8000-000000000001';

function fakeRepository(result: RedeemResult = { kind: 'linked', userId: USER }) {
  return {
    replaceToken: vi.fn<TelegramLinkRepository['replaceToken']>().mockResolvedValue(undefined),
    redeem: vi.fn<TelegramLinkRepository['redeem']>().mockResolvedValue(result),
    linkedAt: vi.fn<TelegramLinkRepository['linkedAt']>().mockResolvedValue(null),
  };
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe('TelegramLinkService.issue', () => {
  it('stores only the hash of a fresh 43-character token, valid for ten minutes', async () => {
    const repository = fakeRepository();
    const service = new TelegramLinkService(repository as unknown as TelegramLinkRepository);
    const { token, expiresAt } = await service.issue(USER, NOW);
    expect(token).toMatch(TELEGRAM_LINK_TOKEN_PATTERN);
    expect(expiresAt.toISOString()).toBe('2026-12-10T12:10:00.000Z');
    expect(repository.replaceToken).toHaveBeenCalledWith(USER, sha256(token), expiresAt);
    expect(JSON.stringify(repository.replaceToken.mock.calls)).not.toContain(token);
  });

  it('never issues the same token twice', async () => {
    const service = new TelegramLinkService(fakeRepository() as unknown as TelegramLinkRepository);
    const first = await service.issue(USER, NOW);
    const second = await service.issue(USER, NOW);
    expect(first.token).not.toBe(second.token);
  });
});

describe('TelegramLinkService.redeem', () => {
  const token = 'A'.repeat(43);

  it('links by the hash of the token and the chat id', async () => {
    const repository = fakeRepository();
    const service = new TelegramLinkService(repository as unknown as TelegramLinkRepository);
    expect(await service.redeem(token, 555, NOW)).toBe(true);
    expect(repository.redeem).toHaveBeenCalledWith(sha256(token), 555n, NOW);
  });

  it('reports an unknown, used or expired token as a failure', async () => {
    const service = new TelegramLinkService(
      fakeRepository({ kind: 'invalid' }) as unknown as TelegramLinkRepository,
    );
    expect(await service.redeem(token, 555, NOW)).toBe(false);
  });

  it.each(['', 'short', 'A'.repeat(44), `${'A'.repeat(42)}.`, `${'A'.repeat(42)} `])(
    'refuses the malformed token %j without asking the database',
    async (malformed) => {
      const repository = fakeRepository();
      const service = new TelegramLinkService(repository as unknown as TelegramLinkRepository);
      expect(await service.redeem(malformed, 555, NOW)).toBe(false);
      expect(repository.redeem).not.toHaveBeenCalled();
    },
  );
});
