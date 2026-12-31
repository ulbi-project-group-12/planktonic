import { UpdateMeRequestSchema } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { OutboxService } from '../../core/outbox/outbox.service.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { UsersRepository } from './users.repository.js';

const userId = '019a8f00-0000-7000-8000-000000000004';

function setup() {
  const update = vi.fn();
  const add = vi.fn().mockResolvedValue({ id: 'event' });
  const changed = vi.fn().mockResolvedValue([{ changed: true }]);
  const tx = { user: { update }, $queryRaw: changed };
  const repository = new UsersRepository(
    {
      $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
    } as unknown as PrismaService,
    { add } as unknown as OutboxService,
  );
  return { repository, update, add, changed, tx };
}

describe('UsersRepository.updateProfile', () => {
  it('updates only the sent fields and returns the public profile', async () => {
    const { repository, update } = setup();
    const stored = { id: userId, name: 'Ada', email: 'ada@example.com', tz: 'UTC', locale: null };
    update.mockResolvedValue(stored);

    const patch = UpdateMeRequestSchema.parse({ tz: 'UTC' });
    await expect(repository.updateProfile(userId, patch)).resolves.toEqual(stored);
    expect(update).toHaveBeenCalledExactlyOnceWith({
      where: { id: userId },
      data: patch,
      select: { id: true, name: true, email: true, tz: true, locale: true, emailVerifiedAt: true },
    });
  });

  it('announces a new time zone in the same transaction, and nothing else (UL-358)', async () => {
    const { repository, add, changed, tx } = setup();
    changed.mockResolvedValueOnce([{ changed: false }]);
    await repository.updateProfile(userId, UpdateMeRequestSchema.parse({ tz: 'UTC' }));
    await repository.updateProfile(userId, UpdateMeRequestSchema.parse({ locale: 'ru' }));
    expect(add).not.toHaveBeenCalled();
    await repository.updateProfile(userId, UpdateMeRequestSchema.parse({ tz: 'Asia/Tokyo' }));
    expect(add).toHaveBeenCalledExactlyOnceWith(tx, 'quiet_time.changed', { userId });
  });
});
