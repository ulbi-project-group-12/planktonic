import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import { type MessageRow, MessagesRepository } from './messages.repository.js';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const AUTHOR = '00000000-0000-7000-8000-000000000002';
const KEY = '019a8f00-0000-7000-8000-000000000004';
const WORKSPACE = '00000000-0000-7000-8000-000000000010';
const PROJECT = '00000000-0000-7000-8000-000000000011';

const row: MessageRow = {
  id: '00000000-0000-7000-8000-000000000003',
  seq: 1n,
  channelId: CHANNEL,
  authorId: AUTHOR,
  clientMsgId: KEY,
  body: 'hello',
  createdAt: new Date('2026-11-18T10:00:00.000Z'),
  editedAt: null,
  version: 1,
  deletedAt: null,
  deletedById: null,
};

const uniqueViolation = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
  code: 'P2002',
  clientVersion: 'test',
});

function setup(findUnique: ReturnType<typeof vi.fn>, $transaction: ReturnType<typeof vi.fn>) {
  const prisma = { message: { findUnique }, $transaction } as unknown as PrismaService;
  return new MessagesRepository(prisma);
}

/** Mocks `$queryRaw` to return queued responses in order. */
function mockQueryRaw(responses: unknown[]) {
  let index = 0;
  return () => Promise.resolve(responses[index++] ?? []);
}

/** Facts for a PUBLIC channel where the author can send. */
const publicChannelFacts = [
  [
    {
      id: CHANNEL,
      type: 'PUBLIC',
      workspace_id: WORKSPACE,
      project_id: PROJECT,
      archived_at: null,
    },
  ],
  [{ deactivated_at: null }],
  [{ user_id: AUTHOR.toLowerCase(), role: 'MEMBER' }],
  [{ role: 'MEMBER' }],
];

function canSend() {
  return true;
}

describe('MessagesRepository.create', () => {
  it('returns a row found before the transaction without opening one', async () => {
    const $transaction = vi.fn();
    const repository = setup(vi.fn().mockResolvedValue(row), $transaction);

    await expect(repository.create(CHANNEL, AUTHOR, KEY, 'hello', () => true)).resolves.toEqual({
      row,
      created: false,
    });
    expect($transaction).not.toHaveBeenCalled();
  });

  it('turns P2002 into the stored row when it exists after the rollback', async () => {
    const findUnique = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(row);
    const repository = setup(findUnique, vi.fn().mockRejectedValue(uniqueViolation));

    await expect(repository.create(CHANNEL, AUTHOR, KEY, 'hello', () => true)).resolves.toEqual({
      row,
      created: false,
    });
  });

  it('rethrows P2002 when no row has the key (another constraint failed)', async () => {
    const repository = setup(
      vi.fn().mockResolvedValue(null),
      vi.fn().mockRejectedValue(uniqueViolation),
    );

    await expect(repository.create(CHANNEL, AUTHOR, KEY, 'hello', () => true)).rejects.toBe(
      uniqueViolation,
    );
  });

  it('rethrows any other error as is', async () => {
    const failure = new Error('connection lost');
    const findUnique = vi.fn().mockResolvedValue(null);
    const repository = setup(findUnique, vi.fn().mockRejectedValue(failure));

    await expect(repository.create(CHANNEL, AUTHOR, KEY, 'hello', () => true)).rejects.toBe(
      failure,
    );
    expect(findUnique).toHaveBeenCalledTimes(1);
  });
});

describe('MessagesRepository.create mentions (UL-234)', () => {
  const ANNA = '00000000-0000-7000-8000-00000000000a';
  const BORIS = '00000000-0000-7000-8000-00000000000b';

  function transactionWith(createMany: ReturnType<typeof vi.fn>, seen: unknown[]) {
    return vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        $queryRaw: mockQueryRaw([...publicChannelFacts, [{ last_seq: 1n }]]),
        message: { create: vi.fn().mockResolvedValue(row) },
        mention: { createMany },
      };
      seen.push(tx);
      return callback(tx);
    });
  }

  it('inserts a row per mentioned reader in the send transaction and reports them', async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    const seen: unknown[] = [];
    const readers = vi.fn().mockResolvedValue([BORIS]);
    const repository = setup(vi.fn().mockResolvedValue(null), transactionWith(createMany, seen));

    await expect(
      repository.create(CHANNEL, AUTHOR, KEY, 'hi', canSend, { userIds: [ANNA, BORIS], readers }),
    ).resolves.toEqual({ row, created: true, mentionedUserIds: [BORIS] });
    expect(readers).toHaveBeenCalledExactlyOnceWith(seen[0], CHANNEL, [ANNA, BORIS]);
    expect(createMany).toHaveBeenCalledExactlyOnceWith({
      data: [{ messageId: row.id, userId: BORIS, channelId: CHANNEL, seq: 1n, kind: 'USER' }],
    });
  });

  it('inserts nothing when no mentioned person may read the channel', async () => {
    const createMany = vi.fn();
    const repository = setup(vi.fn().mockResolvedValue(null), transactionWith(createMany, []));

    await expect(
      repository.create(CHANNEL, AUTHOR, KEY, 'hi', canSend, {
        userIds: [ANNA],
        readers: vi.fn().mockResolvedValue([]),
      }),
    ).resolves.toEqual({ row, created: true, mentionedUserIds: [] });
    expect(createMany).not.toHaveBeenCalled();
  });

  it('asks no access question for a retry found before the transaction', async () => {
    const readers = vi.fn();
    const repository = setup(vi.fn().mockResolvedValue(row), vi.fn());

    await expect(
      repository.create(CHANNEL, AUTHOR, KEY, 'hi', canSend, { userIds: [ANNA], readers }),
    ).resolves.toEqual({ row, created: false });
    expect(readers).not.toHaveBeenCalled();
  });
});

describe('MessagesRepository.update', () => {
  const allowed = { canRead: () => true, canSend };
  const updatedRow: MessageRow = {
    ...row,
    body: 'edited',
    version: 2,
    editedAt: new Date('2026-11-18T12:00:00.000Z'),
  };

  function mockTransaction(
    updateManyResult: { count: number },
    currentRow: MessageRow | null,
  ): ReturnType<typeof vi.fn> {
    return vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const updateMany = vi.fn().mockResolvedValue(updateManyResult);
      const findUnique = vi.fn().mockResolvedValue(currentRow);
      const tx = {
        $queryRaw: mockQueryRaw(publicChannelFacts),
        message: { updateMany, findUnique },
      };
      return callback(tx);
    });
  }

  it('returns the updated row when the conditional update matches', async () => {
    const repository = setup(vi.fn(), mockTransaction({ count: 1 }, updatedRow));

    await expect(repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, allowed)).resolves.toEqual(
      updatedRow,
    );
  });

  it('passes the atomic update fields and increments the version', async () => {
    let capturedTx:
      | {
          $queryRaw: ReturnType<typeof vi.fn>;
          message: { updateMany: ReturnType<typeof vi.fn>; findUnique: ReturnType<typeof vi.fn> };
        }
      | undefined;
    const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const findUnique = vi.fn().mockResolvedValue(updatedRow);
      capturedTx = {
        $queryRaw: vi.fn().mockImplementation(mockQueryRaw(publicChannelFacts)),
        message: { updateMany, findUnique },
      };
      return callback(capturedTx);
    });
    const repository = setup(vi.fn(), $transaction);

    await repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, allowed);
    expect(capturedTx?.message.updateMany).toHaveBeenCalledWith({
      where: {
        id: row.id,
        channelId: CHANNEL,
        authorId: AUTHOR.toLowerCase(),
        version: 1,
        deletedAt: null,
      },
      data: {
        body: 'edited',
        bodyText: 'edited',
        editedAt: expect.any(Date) as Date,
        version: { increment: 1 },
      },
    });
  });

  it('returns not_found when the channel does not exist', async () => {
    const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        $queryRaw: mockQueryRaw([[]]),
        message: { updateMany: vi.fn(), findUnique: vi.fn() },
      };
      return callback(tx);
    });
    const repository = setup(vi.fn(), $transaction);

    await expect(repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, allowed)).resolves.toBe(
      'not_found',
    );
  });

  function lockedFactsOnly() {
    const updateMany = vi.fn();
    const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        $queryRaw: mockQueryRaw(publicChannelFacts),
        message: { updateMany, findUnique: vi.fn() },
      };
      return callback(tx);
    });
    return { repository: setup(vi.fn(), $transaction), updateMany };
  }

  it('returns forbidden when the channel is readable but refuses writes', async () => {
    const { repository, updateMany } = lockedFactsOnly();

    await expect(
      repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, {
        canRead: () => true,
        canSend: () => false,
      }),
    ).resolves.toBe('forbidden');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('returns not_found when read access was lost before the locked re-check', async () => {
    const { repository, updateMany } = lockedFactsOnly();

    await expect(
      repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, {
        canRead: () => false,
        canSend: () => false,
      }),
    ).resolves.toBe('not_found');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('returns not_found when the message does not exist', async () => {
    const repository = setup(vi.fn(), mockTransaction({ count: 0 }, null));

    await expect(repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, allowed)).resolves.toBe(
      'not_found',
    );
  });

  it('returns not_found when the message belongs to another channel', async () => {
    const repository = setup(
      vi.fn(),
      mockTransaction({ count: 0 }, { ...row, channelId: '00000000-0000-7000-8000-000000000099' }),
    );

    await expect(repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, allowed)).resolves.toBe(
      'not_found',
    );
  });

  it('returns forbidden when the message belongs to another author', async () => {
    const repository = setup(
      vi.fn(),
      mockTransaction({ count: 0 }, { ...row, authorId: '00000000-0000-7000-8000-000000000009' }),
    );

    await expect(repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, allowed)).resolves.toBe(
      'forbidden',
    );
  });

  it('returns conflict when the author matches but the version does not', async () => {
    const repository = setup(vi.fn(), mockTransaction({ count: 0 }, { ...row, version: 2 }));

    await expect(repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, allowed)).resolves.toBe(
      'conflict',
    );
  });

  it('returns not_found when the message has already been soft-deleted', async () => {
    const repository = setup(
      vi.fn(),
      mockTransaction(
        { count: 0 },
        { ...row, body: '', deletedAt: new Date('2026-11-18T13:00:00.000Z') },
      ),
    );

    await expect(repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, allowed)).resolves.toBe(
      'not_found',
    );
  });
});

describe('MessagesRepository.delete', () => {
  const allowed = { canRead: () => true, canDelete: canSend, canModerate: () => false };
  const moderator = { canRead: () => true, canDelete: canSend, canModerate: () => true };
  const ADMIN = '00000000-0000-7000-8000-000000000020';
  const deletedRow: MessageRow = {
    ...row,
    body: '',
    deletedAt: new Date('2026-11-18T13:00:00.000Z'),
    deletedById: AUTHOR,
  };

  function mockTransaction(
    updateManyResult: { count: number },
    currentRow: MessageRow | null,
  ): ReturnType<typeof vi.fn> {
    return vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const updateMany = vi.fn().mockResolvedValue(updateManyResult);
      const findUnique = vi.fn().mockResolvedValue(currentRow);
      const tx = {
        $queryRaw: mockQueryRaw(publicChannelFacts),
        message: { updateMany, findUnique },
      };
      return callback(tx);
    });
  }

  it('returns the soft-deleted row when the conditional update matches', async () => {
    const repository = setup(vi.fn(), mockTransaction({ count: 1 }, deletedRow));

    await expect(repository.delete(CHANNEL, row.id, AUTHOR, allowed)).resolves.toEqual(deletedRow);
  });

  it('clears body and bodyText, sets deletedAt and bumps version atomically', async () => {
    let capturedTx:
      | {
          $queryRaw: ReturnType<typeof vi.fn>;
          message: { updateMany: ReturnType<typeof vi.fn>; findUnique: ReturnType<typeof vi.fn> };
        }
      | undefined;
    const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const findUnique = vi.fn().mockResolvedValue(deletedRow);
      capturedTx = {
        $queryRaw: vi.fn().mockImplementation(mockQueryRaw(publicChannelFacts)),
        message: { updateMany, findUnique },
      };
      return callback(capturedTx);
    });
    const repository = setup(vi.fn(), $transaction);

    await repository.delete(CHANNEL, row.id, AUTHOR, allowed);
    expect(capturedTx?.message.updateMany).toHaveBeenCalledWith({
      where: {
        id: row.id,
        channelId: CHANNEL,
        authorId: AUTHOR.toLowerCase(),
        deletedAt: null,
      },
      data: {
        deletedAt: expect.any(Date) as Date,
        deletedById: AUTHOR.toLowerCase(),
        body: '',
        bodyText: '',
        version: { increment: 1 },
      },
    });
  });

  it('returns the existing tombstone idempotently when already deleted by the author', async () => {
    const repository = setup(vi.fn(), mockTransaction({ count: 0 }, deletedRow));

    await expect(repository.delete(CHANNEL, row.id, AUTHOR, allowed)).resolves.toEqual(deletedRow);
  });

  it('returns not_found when the channel does not exist', async () => {
    const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        $queryRaw: mockQueryRaw([[]]),
        message: { updateMany: vi.fn(), findUnique: vi.fn() },
      };
      return callback(tx);
    });
    const repository = setup(vi.fn(), $transaction);

    await expect(repository.delete(CHANNEL, row.id, AUTHOR, allowed)).resolves.toBe('not_found');
  });

  it('returns forbidden when the channel is readable but refuses writes', async () => {
    const updateMany = vi.fn();
    const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        $queryRaw: mockQueryRaw(publicChannelFacts),
        message: { updateMany, findUnique: vi.fn() },
      };
      return callback(tx);
    });
    const repository = setup(vi.fn(), $transaction);

    await expect(
      repository.delete(CHANNEL, row.id, AUTHOR, {
        canRead: () => true,
        canDelete: () => false,
        canModerate: () => false,
      }),
    ).resolves.toBe('forbidden');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('returns not_found when the message does not exist or belongs to another channel', async () => {
    const missingRepo = setup(vi.fn(), mockTransaction({ count: 0 }, null));
    await expect(missingRepo.delete(CHANNEL, row.id, AUTHOR, allowed)).resolves.toBe('not_found');

    const foreignChannelRepo = setup(
      vi.fn(),
      mockTransaction({ count: 0 }, { ...row, channelId: '00000000-0000-7000-8000-000000000099' }),
    );
    await expect(foreignChannelRepo.delete(CHANNEL, row.id, AUTHOR, allowed)).resolves.toBe(
      'not_found',
    );
  });

  it('returns forbidden when the message belongs to another author', async () => {
    const repository = setup(
      vi.fn(),
      mockTransaction({ count: 0 }, { ...row, authorId: '00000000-0000-7000-8000-000000000009' }),
    );

    await expect(repository.delete(CHANNEL, row.id, AUTHOR, allowed)).resolves.toBe('forbidden');
  });

  describe('by a moderator (UL-478)', () => {
    function captureUpdate(currentRow: MessageRow | null, count = 1) {
      const updateMany = vi.fn().mockResolvedValue({ count });
      const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
        callback({
          $queryRaw: mockQueryRaw(publicChannelFacts),
          message: { updateMany, findUnique: vi.fn().mockResolvedValue(currentRow) },
        }),
      );
      return { updateMany, repository: setup(vi.fn(), $transaction) };
    }

    it('drops the author condition and records the moderator as the deleter', async () => {
      const tombstone = { ...deletedRow, deletedById: ADMIN };
      const { updateMany, repository } = captureUpdate(tombstone);

      await expect(repository.delete(CHANNEL, row.id, ADMIN, moderator)).resolves.toEqual(
        tombstone,
      );
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: row.id, channelId: CHANNEL, deletedAt: null },
        data: expect.objectContaining({ deletedById: ADMIN }) as unknown,
      });
    });

    it("returns someone else's existing tombstone without overwriting its deleter", async () => {
      const { repository } = captureUpdate(deletedRow, 0);

      await expect(repository.delete(CHANNEL, row.id, ADMIN, moderator)).resolves.toEqual(
        deletedRow,
      );
    });

    it('still refuses an archived or read-only channel', async () => {
      const { updateMany, repository } = captureUpdate(row);

      await expect(
        repository.delete(CHANNEL, row.id, ADMIN, { ...moderator, canDelete: () => false }),
      ).resolves.toBe('forbidden');
      expect(updateMany).not.toHaveBeenCalled();
    });

    it("reads the caller's channel role of a PUBLIC channel for the moderation check", async () => {
      const canModerate = vi.fn().mockReturnValue(true);
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
        callback({
          $queryRaw: mockQueryRaw([...publicChannelFacts, [{ role: 'ADMIN' }]]),
          message: { updateMany, findUnique: vi.fn().mockResolvedValue(deletedRow) },
        }),
      );
      const repository = setup(vi.fn(), $transaction);

      await repository.delete(CHANNEL, row.id, AUTHOR, { ...moderator, canModerate });
      expect(canModerate).toHaveBeenCalledWith(
        expect.objectContaining({ channelRole: 'ADMIN', workspaceRole: 'MEMBER' }),
      );
    });

    it('still answers not_found for a message of another channel', async () => {
      const { repository } = captureUpdate(
        { ...row, channelId: '00000000-0000-7000-8000-000000000099' },
        0,
      );

      await expect(repository.delete(CHANNEL, row.id, ADMIN, moderator)).resolves.toBe('not_found');
    });
  });
});
