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

describe('MessagesRepository mentions (UL-234, UL-235)', () => {
  const ANNA = '00000000-0000-7000-8000-00000000000a';
  const BORIS = '00000000-0000-7000-8000-00000000000b';
  const CLARA = '00000000-0000-7000-8000-00000000000c';

  function mentionDouble(existing: { userId: string; kind: string }[] = []) {
    return {
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue(existing),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
      update: vi.fn().mockResolvedValue({}),
    };
  }

  function transactionWith(
    mention: ReturnType<typeof mentionDouble>,
    seen: unknown[],
    message: Record<string, unknown> = { create: vi.fn().mockResolvedValue(row) },
    raw: unknown[] = [...publicChannelFacts, [{ last_seq: 1n }]],
  ) {
    return vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const tx = { $queryRaw: mockQueryRaw(raw), message, mention };
      seen.push(tx);
      return callback(tx);
    });
  }

  it('inserts a row per resolved mention in the send transaction and reports them', async () => {
    const mention = mentionDouble();
    const seen: unknown[] = [];
    const resolve = vi.fn().mockResolvedValue([
      { userId: BORIS, kind: 'USER' },
      { userId: CLARA, kind: 'HERE' },
    ]);
    const repository = setup(vi.fn().mockResolvedValue(null), transactionWith(mention, seen));

    await expect(repository.create(CHANNEL, AUTHOR, KEY, 'hi', canSend, resolve)).resolves.toEqual({
      row,
      created: true,
      mentioned: [
        { userId: BORIS, kind: 'USER' },
        { userId: CLARA, kind: 'HERE' },
      ],
    });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(seen[0], CHANNEL);
    expect(mention.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [
        { messageId: row.id, userId: BORIS, channelId: CHANNEL, seq: 1n, kind: 'USER' },
        { messageId: row.id, userId: CLARA, channelId: CHANNEL, seq: 1n, kind: 'HERE' },
      ],
    });
  });

  it('inserts nothing when nobody is mentioned', async () => {
    const mention = mentionDouble();
    const repository = setup(vi.fn().mockResolvedValue(null), transactionWith(mention, []));

    await expect(
      repository.create(CHANNEL, AUTHOR, KEY, 'hi', canSend, vi.fn().mockResolvedValue([])),
    ).resolves.toEqual({ row, created: true, mentioned: [] });
    expect(mention.createMany).not.toHaveBeenCalled();
  });

  it('resolves nobody for a retry found before the transaction', async () => {
    const resolve = vi.fn();
    const repository = setup(vi.fn().mockResolvedValue(row), vi.fn());

    await expect(repository.create(CHANNEL, AUTHOR, KEY, 'hi', canSend, resolve)).resolves.toEqual({
      row,
      created: false,
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('syncs an edit: drops the unmentioned, adds the new, updates a changed kind', async () => {
    const mention = mentionDouble([
      { userId: ANNA, kind: 'USER' },
      { userId: BORIS, kind: 'HERE' },
    ]);
    const edited = { ...row, version: 2 };
    const message = {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue(edited),
    };
    const repository = setup(vi.fn(), transactionWith(mention, [], message, publicChannelFacts));
    const resolve = vi.fn().mockResolvedValue([
      { userId: BORIS, kind: 'USER' },
      { userId: CLARA, kind: 'USER' },
    ]);
    const allowed = { canRead: () => true, canSend };

    await expect(
      repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, allowed, resolve),
    ).resolves.toEqual({ row: edited, addedMentions: [{ userId: CLARA, kind: 'USER' }] });
    expect(mention.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { messageId: row.id, userId: { in: [ANNA] } },
    });
    expect(mention.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [{ messageId: row.id, userId: CLARA, channelId: CHANNEL, seq: 1n, kind: 'USER' }],
    });
    expect(mention.update).toHaveBeenCalledExactlyOnceWith({
      where: { messageId_userId: { messageId: row.id, userId: BORIS } },
      data: { kind: 'USER' },
    });
  });

  it('touches no mention when an edit keeps them all', async () => {
    const mention = mentionDouble([{ userId: ANNA, kind: 'USER' }]);
    const message = {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue(row),
    };
    const repository = setup(vi.fn(), transactionWith(mention, [], message, publicChannelFacts));

    await expect(
      repository.update(
        CHANNEL,
        row.id,
        AUTHOR,
        'edited',
        1,
        { canRead: () => true, canSend },
        vi.fn().mockResolvedValue([{ userId: ANNA, kind: 'USER' }]),
      ),
    ).resolves.toEqual({ row, addedMentions: [] });
    expect(mention.deleteMany).not.toHaveBeenCalled();
    expect(mention.createMany).not.toHaveBeenCalled();
    expect(mention.update).not.toHaveBeenCalled();
  });

  it('removes the mentions of a deleted message in its transaction', async () => {
    const mention = mentionDouble();
    const tombstone = { ...row, body: '', deletedAt: new Date(), deletedById: AUTHOR, version: 2 };
    const message = {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUnique: vi.fn().mockResolvedValue(tombstone),
    };
    const repository = setup(vi.fn(), transactionWith(mention, [], message, publicChannelFacts));
    const access = { canRead: () => true, canDelete: () => true, canModerate: () => false };

    await expect(repository.delete(CHANNEL, row.id, AUTHOR, access)).resolves.toEqual(tombstone);
    expect(mention.deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { messageId: row.id } });
  });

  it('removes no mention when the delete matched nothing', async () => {
    const mention = mentionDouble();
    const message = {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      findUnique: vi.fn().mockResolvedValue({ ...row, authorId: ANNA }),
    };
    const repository = setup(vi.fn(), transactionWith(mention, [], message, publicChannelFacts));
    const access = { canRead: () => true, canDelete: () => true, canModerate: () => false };

    await expect(repository.delete(CHANNEL, row.id, AUTHOR, access)).resolves.toBe('forbidden');
    expect(mention.deleteMany).not.toHaveBeenCalled();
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
      {
        row: updatedRow,
        addedMentions: [],
      },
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
        mention: { deleteMany: vi.fn() },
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
          mention: { deleteMany: ReturnType<typeof vi.fn> };
        }
      | undefined;
    const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const findUnique = vi.fn().mockResolvedValue(deletedRow);
      capturedTx = {
        $queryRaw: vi.fn().mockImplementation(mockQueryRaw(publicChannelFacts)),
        message: { updateMany, findUnique },
        mention: { deleteMany: vi.fn() },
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
          mention: { deleteMany: vi.fn() },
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
          mention: { deleteMany: vi.fn() },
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
