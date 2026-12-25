import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  ScheduledMessagesRepository,
  SendSupersededError,
} from './scheduled-messages.repository.js';

const ID = '019a8f00-0000-7000-8000-0000000000aa';
const AUTHOR = '00000000-0000-7000-8000-000000000002';
const NOW = new Date('2026-12-11T18:00:00.000Z');
const NEXT_WEEK = new Date('2026-12-18T06:00:00.000Z');

function setup(rows: { findFirst?: unknown; findUnique?: unknown; claimed?: unknown } = {}) {
  const scheduledMessage = {
    updateManyAndReturn: vi
      .fn()
      .mockResolvedValue(rows.claimed === undefined ? [] : [rows.claimed]),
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
      claimed: { ...before, version: 2, status: 'SENDING', sendAt: NOW },
    });

    const claimed = await repository.claimForSendNow(ID, AUTHOR, NOW);
    expect(scheduledMessage.updateManyAndReturn).toHaveBeenCalledWith({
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

describe('ScheduledMessagesRepository: only the claimed version is marked (UL-590)', () => {
  it.each([
    [1, true],
    [0, false],
  ])(
    'marks it sent or failed by its version, and says whether it did (%i row)',
    async (count, changed) => {
      const { repository, scheduledMessage } = setup();
      scheduledMessage.updateMany.mockResolvedValue({ count });

      await expect(repository.markSent(ID, 2, 'm-1')).resolves.toBe(changed);
      expect(scheduledMessage.updateMany).toHaveBeenLastCalledWith({
        where: { id: ID, version: 2, status: 'SENDING' },
        data: { status: 'SENT', messageId: 'm-1', failureCode: null },
      });
      await expect(repository.markFailed(ID, 2, 'server.internal')).resolves.toBe(changed);
      expect(scheduledMessage.updateMany).toHaveBeenLastCalledWith({
        where: { id: ID, version: 2, status: 'SENDING' },
        data: { status: 'FAILED', failureCode: 'server.internal' },
      });
    },
  );

  it('claims with the row its own update wrote, never one read later', async () => {
    // Between a claim and a second read the sweep and another sender may put v4 there.
    const own = { id: ID, authorId: AUTHOR, version: 2, status: 'SENDING', body: 'own text' };
    const successor = { ...own, version: 4, body: 'new text' };
    const { repository } = setup({
      findFirst: { ...own, version: 1, status: 'PENDING' },
      findUnique: successor,
      claimed: own,
    });

    await expect(repository.claimForJob(ID, 2)).resolves.toBe(own);
    await expect(repository.claimForSendNow(ID, AUTHOR, NOW)).resolves.toMatchObject({ row: own });
  });

  it('claims nothing when its update matched no row', async () => {
    const { repository } = setup({ findFirst: { version: 1, status: 'SENDING' } });

    await expect(repository.claimForJob(ID, 2)).resolves.toBeNull();
    await expect(repository.claimForSendNow(ID, AUTHOR, NOW)).resolves.toBe('sending');
  });

  it('looks for a sent message by the version that sent it', async () => {
    const { repository, scheduledMessage } = setup();

    await expect(repository.findSent(ID, 2)).resolves.toBeNull();
    expect(scheduledMessage.findFirst).toHaveBeenCalledWith({
      where: { id: ID, version: 2, status: 'SENT' },
    });
  });

  function transaction(count: number) {
    const updateMany = vi.fn().mockResolvedValue({ count });
    const findUniqueOrThrow = vi.fn().mockResolvedValue({ id: 'm-1' });
    const tx = { message: { findUniqueOrThrow }, scheduledMessage: { updateMany } };
    return { tx: tx as unknown as Prisma.TransactionClient, updateMany };
  }
  const claimed = { id: ID, version: 2, authorId: AUTHOR, clientMsgId: 'key' };

  it('marks it sent inside the transaction that inserts its message', async () => {
    const { repository, scheduledMessage } = setup();
    const { tx, updateMany } = transaction(1);

    await repository.markSentIn(tx, claimed);

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: ID, version: 2, status: 'SENDING' },
      data: { status: 'SENT', messageId: 'm-1', failureCode: null },
    });
    expect(scheduledMessage.updateMany).not.toHaveBeenCalled();
  });

  it('throws in that transaction when the claim is no longer its own', async () => {
    const { repository } = setup();

    await expect(repository.markSentIn(transaction(0).tx, claimed)).rejects.toBeInstanceOf(
      SendSupersededError,
    );
  });
});
