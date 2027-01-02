import { SCHEDULED_MESSAGES_PENDING_MAX } from '@app/contracts';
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
      where: {
        id: ID,
        authorId: AUTHOR,
        version: 1,
        status: { in: ['PENDING', 'FAILED'] },
        failureCode: null,
      },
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

describe('ScheduledMessagesRepository.create when its key is a message already (UL-1051)', () => {
  const CHANNEL = '019a8f00-0000-7000-8000-0000000000bb';
  const data = {
    channelId: CHANNEL,
    authorId: AUTHOR,
    clientMsgId: ID,
    body: 'hello',
    sendAt: NOW,
  };
  const message = {
    id: 'm-1',
    channelId: CHANNEL,
    parentId: null,
    forwardedFromId: null,
    body: 'hello',
    version: 1,
  };
  const SENT = { status: 'SENT', messageId: 'm-1' };
  const FAILED = { status: 'FAILED', failureCode: 'scheduled_message.already_sent' };

  it.each([
    ['no message', null, {}],
    ['the same text', message, SENT],
    ['the same text, edited since', { ...message, body: 'edited', version: 2 }, SENT],
    ['the same text, deleted since', { ...message, body: '', version: 2 }, SENT],
    ['another text', { ...message, body: 'other' }, FAILED],
    ['a forward with that note', { ...message, forwardedFromId: 'm-0' }, FAILED],
    // As before: the send path refuses those with its own reason.
    ['a message of another channel', { ...message, channelId: AUTHOR }, {}],
    ['a thread reply', { ...message, parentId: 'm-0' }, {}],
  ])('%s', async (_what, found, settled) => {
    const steps: string[] = [];
    const create = vi.fn().mockResolvedValue({ id: ID });
    const tx = {
      // The lock and the count of the cap (UL-920), far below it here.
      $executeRaw: vi.fn(),
      $queryRaw: vi.fn((sql: TemplateStringsArray) => {
        steps.push(sql.join('?'));
        return Promise.resolve([]);
      }),
      message: {
        findUnique: vi.fn(() => {
          steps.push('read');
          return Promise.resolve(found);
        }),
      },
      scheduledMessage: { count: vi.fn().mockResolvedValue(0), create },
    };
    const repository = new ScheduledMessagesRepository({
      $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
    } as unknown as PrismaService);

    await expect(repository.create(data)).resolves.toEqual({ row: { id: ID }, created: true });
    expect(create).toHaveBeenCalledExactlyOnceWith({ data: { ...data, ...settled } });
    // The lock comes first, or a message inserted between the two would be missed by both.
    expect(steps).toEqual([expect.stringMatching(/FROM channels .* FOR SHARE$/), 'read']);
  });
});

describe('ScheduledMessagesRepository: a key that belongs to another message (UL-1051)', () => {
  const failed = (failureCode: string | null) => ({
    id: ID,
    authorId: AUTHOR,
    version: 3,
    status: 'FAILED',
    failureCode,
    clientMsgId: 'old-key',
    sendAt: NOW,
  });
  /** The data of the only change made. */
  const written = (change: ReturnType<typeof vi.fn>) =>
    (change.mock.calls[0]![0] as { data: { clientMsgId?: string } }).data;

  it.each([
    ['scheduled_message.already_sent', true],
    ['message.client_msg_id_reused', true],
    ['message.send_forbidden', false],
    [null, false],
  ])('%s: a new key on a move and on "send now": %s', async (failureCode, isNew) => {
    const key: unknown = isNew ? expect.stringMatching(/^[0-9a-f-]{36}$/) : undefined;
    const { repository, scheduledMessage } = setup({ findFirst: failed(failureCode) });

    await repository.update(ID, AUTHOR, { sendAt: NEXT_WEEK });
    expect(written(scheduledMessage.updateMany).clientMsgId).toEqual(key);
    await repository.claimForSendNow(ID, AUTHOR, NOW);
    expect(written(scheduledMessage.updateManyAndReturn).clientMsgId).toEqual(key);
  });

  it('keeps the key and the failure when only the text changes', async () => {
    const { repository, scheduledMessage } = setup({
      findFirst: failed('scheduled_message.already_sent'),
    });
    await repository.update(ID, AUTHOR, { body: 'again' });
    expect(written(scheduledMessage.updateMany)).toEqual({
      body: 'again',
      version: { increment: 1 },
    });
  });

  it('moves only what it has read: a key taken since then refuses the move', async () => {
    const { repository, scheduledMessage } = setup({
      findFirst: { ...failed(null), status: 'PENDING' },
    });
    scheduledMessage.updateMany.mockResolvedValue({ count: 0 });
    await expect(repository.update(ID, AUTHOR, { sendAt: NEXT_WEEK })).resolves.toBe('sending');
    expect(scheduledMessage.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ failureCode: null }) as unknown }),
    );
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

describe('ScheduledMessagesRepository.create at the most pending ones (UL-920)', () => {
  const data = {
    channelId: '019a8f00-0000-7000-8000-0000000000bb',
    authorId: AUTHOR,
    clientMsgId: ID,
    body: 'one more',
    sendAt: NEXT_WEEK,
  };

  function at(pending: number, ofThisKey = 0, message: unknown = null) {
    const create = vi.fn().mockResolvedValue({ id: ID });
    // The first count is of the pending ones, the second of the stored key.
    const count = vi.fn().mockResolvedValueOnce(pending).mockResolvedValue(ofThisKey);
    const tx = {
      $executeRaw: vi.fn(),
      $queryRaw: vi.fn(),
      message: { findUnique: vi.fn().mockResolvedValue(message) },
      scheduledMessage: { create, count },
    };
    const repository = new ScheduledMessagesRepository({
      $transaction: (run: (client: unknown) => unknown) => run(tx),
    } as unknown as PrismaService);
    return { repository, create, count, lock: tx.$executeRaw };
  }

  it('stores the last one that fits, counted under the lock', async () => {
    const { repository, create, count, lock } = at(SCHEDULED_MESSAGES_PENDING_MAX - 1);
    await expect(repository.create(data)).resolves.toMatchObject({ created: true });
    expect(lock).toHaveBeenCalledBefore(count);
    expect(count).toHaveBeenCalledBefore(create);
  });

  it('lets a stored key through to the insert, which its unique index answers', async () => {
    // A retry that waited for the lock while its first copy took the last place.
    const { repository, create } = at(SCHEDULED_MESSAGES_PENDING_MAX, 1);
    await expect(repository.create(data)).resolves.not.toBe('limit');
    expect(create).toHaveBeenCalled();
  });

  it('stores a key that is a message already as settled, over the cap too', async () => {
    const message = {
      id: 'm-1',
      channelId: data.channelId,
      parentId: null,
      forwardedFromId: null,
      body: data.body,
      version: 1,
    };
    const { repository, create } = at(SCHEDULED_MESSAGES_PENDING_MAX, 0, message);
    await expect(repository.create(data)).resolves.toMatchObject({ created: true });
    expect(create).toHaveBeenCalledWith({ data: { ...data, status: 'SENT', messageId: 'm-1' } });
  });

  it('stores nothing over the cap', async () => {
    const { repository, create } = at(SCHEDULED_MESSAGES_PENDING_MAX);
    await expect(repository.create(data)).resolves.toBe('limit');
    expect(create).not.toHaveBeenCalled();
  });
});
