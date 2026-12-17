import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { ScheduledMessagesRepository } from './scheduled-messages.repository.js';

const ID = '019a8f00-0000-7000-8000-0000000000aa';
const AUTHOR = '00000000-0000-7000-8000-000000000002';
const NOW = new Date('2026-12-11T18:00:00.000Z');
const NEXT_WEEK = new Date('2026-12-18T06:00:00.000Z');

function setup(rows: { findFirst?: unknown; findUnique?: unknown } = {}) {
  const scheduledMessage = {
    updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    findFirst: vi.fn().mockResolvedValue(rows.findFirst ?? null),
    findUnique: vi.fn().mockResolvedValue(rows.findUnique ?? null),
  };
  const repository = new ScheduledMessagesRepository({
    scheduledMessage,
  } as unknown as PrismaService);
  return { repository, scheduledMessage };
}

describe('ScheduledMessagesRepository (UL-201)', () => {
  it('releases a stale send and returns only the version it wrote itself', async () => {
    // An edit wrote v4 right after the release wrote v3: that one is not the release's to queue.
    const { repository, scheduledMessage } = setup({ findFirst: null });

    await expect(repository.releaseStale(ID, 2, NOW)).resolves.toBeNull();
    expect(scheduledMessage.findFirst).toHaveBeenCalledWith({
      where: { id: ID, version: 3, status: 'PENDING' },
    });
  });

  it('claims "send now" as due now, and gives the old time back when it is undone', async () => {
    const before = {
      id: ID,
      authorId: AUTHOR,
      version: 1,
      status: 'PENDING',
      failureCode: null,
      sendAt: NEXT_WEEK,
    };
    const { repository, scheduledMessage } = setup({
      findFirst: before,
      findUnique: { ...before, version: 2, status: 'SENDING', sendAt: NOW },
    });

    const claimed = await repository.claimForSendNow(ID, AUTHOR, NOW);
    expect(scheduledMessage.updateMany).toHaveBeenLastCalledWith({
      where: { id: ID, authorId: AUTHOR, version: 1, status: { in: ['PENDING', 'FAILED'] } },
      data: { status: 'SENDING', sendAt: NOW, version: { increment: 1 } },
    });
    if (typeof claimed === 'string') throw new Error(claimed);

    await repository.unclaimSendNow(claimed.row, claimed.previous);
    expect(scheduledMessage.updateMany).toHaveBeenLastCalledWith({
      where: { id: ID, version: 2, status: 'SENDING' },
      data: { status: 'PENDING', failureCode: null, sendAt: NEXT_WEEK, version: 1 },
    });
  });
});
