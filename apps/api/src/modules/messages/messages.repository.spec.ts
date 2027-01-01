import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutboxService } from '../../core/outbox/outbox.service.js';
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
  parentId: null,
  threadSeq: null,
  replyCount: 0,
  lastReplyAt: null,
  kind: 'USER',
  forwardedFromId: null,
  forwardedChannelId: null,
  forwardedBody: null,
  forwardedCreatedAt: null,
};

const uniqueViolation = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
  code: 'P2002',
  clientVersion: 'test',
});

/** The outbox the mentions write their `mention.created` event to (UL-341). */
const outbox = { add: vi.fn().mockResolvedValue({ id: 'outbox-id' }) };

function setup(findUnique: ReturnType<typeof vi.fn>, $transaction: ReturnType<typeof vi.fn>) {
  const prisma = { message: { findUnique }, $transaction } as unknown as PrismaService;
  return new MessagesRepository(prisma, outbox as unknown as OutboxService);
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

  // The statement itself runs in `scheduled-messages.int-spec.ts`.
  it.each([
    ['the same key', 1, 'hello', null, true],
    ['no scheduled message', 0, 'hello', null, false],
    ['a forward, which has no text of its own', 1, null, CHANNEL, true],
  ])(
    'settles the scheduled message of its key last, after the mentions (UL-1051): %s',
    async (_what, count, sentText, forwardedFromId, settledSchedule) => {
      const steps: string[] = [];
      let settled: unknown[] = [];
      const queryRaw = mockQueryRaw([...publicChannelFacts, [{ last_seq: 1n }]]);
      const $transaction = vi.fn((callback: (tx: unknown) => Promise<unknown>) =>
        callback({
          $queryRaw: queryRaw,
          $executeRaw: (sql: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
            // Other statements come as one `Prisma.sql`.
            if (!Array.isArray(sql) || !sql.join('').includes('UPDATE scheduled_messages'))
              return Promise.resolve(0);
            steps.push('settle');
            settled = values;
            return Promise.resolve(count);
          },
          message: { create: () => Promise.resolve({ ...row, body: 'hello', forwardedFromId }) },
        }),
      );
      const repository = setup(vi.fn().mockResolvedValue(null), $transaction);

      await expect(
        repository.create(CHANNEL, AUTHOR, KEY, 'hello', canSend, () => {
          steps.push('mentions');
          return Promise.resolve([]);
        }),
      ).resolves.toMatchObject({ created: true, settledSchedule });
      expect(steps).toEqual(['mentions', 'settle']);
      expect((settled[0] as Prisma.Sql).values).toEqual([sentText]);
    },
  );

  describe('when a file is already attached (UL-881)', () => {
    const FILE = '00000000-0000-7000-8000-0000000000f1';
    const attachedFile = {
      id: FILE,
      channel_id: CHANNEL,
      uploader_id: AUTHOR,
      status: 'READY',
      completed: true,
      attached: true,
    };

    /** `stored` is what the key finds once the transaction has ended; before that, nothing. */
    function sendWithTakenFile(stored: MessageRow | null) {
      let ended = false;
      const findUnique = vi.fn(() => Promise.resolve(ended ? stored : null));
      const create = vi.fn();
      const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
        const result = await callback({
          $queryRaw: mockQueryRaw([...publicChannelFacts, [attachedFile]]),
          message: { create },
        });
        ended = true;
        return result;
      });
      const result = setup(findUnique, $transaction).create(
        CHANNEL,
        AUTHOR,
        KEY,
        'hello',
        canSend,
        undefined,
        undefined,
        [FILE],
      );
      return { result, findUnique, create };
    }

    it('answers with the message the first copy of the send stored meanwhile', async () => {
      const { result, findUnique, create } = sendWithTakenFile(row);

      await expect(result).resolves.toEqual({ row, created: false });
      expect(create).not.toHaveBeenCalled();
      expect(findUnique).toHaveBeenLastCalledWith({
        where: { authorId_clientMsgId: { authorId: AUTHOR, clientMsgId: KEY } },
      });
    });

    it('refuses the file when the author has no message under the key', async () => {
      const { result, create } = sendWithTakenFile(null);

      await expect(result).resolves.toBe('attachment_invalid');
      expect(create).not.toHaveBeenCalled();
    });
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
        $executeRaw: vi.fn().mockResolvedValue(0),
        standupSummary: { updateMany: vi.fn(), deleteMany: vi.fn() },
        message: { updateMany, findUnique },
      };
      return callback(tx);
    });
  }

  describe('mentions (UL-235)', () => {
    const ANN = '00000000-0000-7000-8000-0000000000a1';
    const BOB = '00000000-0000-7000-8000-0000000000b2';
    const CAT = '00000000-0000-7000-8000-0000000000c3';

    beforeEach(() => {
      outbox.add.mockClear();
    });

    function mentionTransaction(
      had: { userId: string; kind: 'USER' | 'HERE' }[],
      bodyBefore = 'before',
      stored: Partial<MessageRow> & { kind?: string } = {},
    ) {
      const mention = {
        findMany: vi.fn().mockResolvedValue(had),
        deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
      };
      const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) =>
        callback({
          $queryRaw: mockQueryRaw([
            ...publicChannelFacts,
            [{ body: bodyBefore, body_text: bodyBefore }],
          ]),
          $executeRaw: vi.fn().mockResolvedValue(0),
          standupSummary: { updateMany: vi.fn(), deleteMany: vi.fn() },
          message: {
            updateMany: vi.fn().mockResolvedValue({ count: 1 }),
            findUnique: vi.fn().mockResolvedValue({ ...updatedRow, ...stored }),
          },
          mention,
        }),
      );
      return { mention, repository: setup(vi.fn(), $transaction) };
    }

    it('drops rows no longer mentioned, adds the new, updates a changed kind, returns the new', async () => {
      // Before: ANN named, BOB by <!here>. After: BOB named, CAT by <!here>.
      const { mention, repository } = mentionTransaction([
        { userId: ANN, kind: 'USER' },
        { userId: BOB, kind: 'HERE' },
      ]);
      const resolve = vi.fn().mockResolvedValue([
        { userId: BOB, kind: 'USER' },
        { userId: CAT, kind: 'HERE' },
      ]);

      const result = await repository.update(
        CHANNEL,
        row.id,
        AUTHOR,
        'edited',
        1,
        allowed,
        null,
        resolve,
      );

      expect(result).toEqual({ ...updatedRow, newMentions: [{ userId: CAT, kind: 'HERE' }] });
      expect(mention.deleteMany).toHaveBeenCalledWith({
        where: { messageId: row.id, userId: { in: [ANN] } },
      });
      expect(mention.updateMany).toHaveBeenCalledTimes(1);
      expect(mention.updateMany).toHaveBeenCalledWith({
        where: { messageId: row.id, userId: { in: [BOB] } },
        data: { kind: 'USER' },
      });
      expect(mention.createMany).toHaveBeenCalledWith({
        data: [{ userId: CAT, messageId: row.id, channelId: CHANNEL, seq: row.seq, kind: 'HERE' }],
      });
      // Only the newly mentioned get a notification event, in the edit's transaction (UL-341).
      expect(outbox.add).toHaveBeenCalledWith(expect.anything(), 'mention.created', {
        messageId: row.id,
        channelId: CHANNEL,
        workspaceId: WORKSPACE,
        parentId: null,
        authorId: updatedRow.authorId,
        recipients: [{ userId: CAT, kind: 'HERE' }],
      });
    });

    it('writes nothing and reports nobody new when the mentions are unchanged', async () => {
      const { mention, repository } = mentionTransaction([{ userId: ANN, kind: 'USER' }]);
      const resolve = vi.fn().mockResolvedValue([{ userId: ANN, kind: 'USER' }]);

      const result = await repository.update(
        CHANNEL,
        row.id,
        AUTHOR,
        'edited',
        1,
        allowed,
        null,
        resolve,
      );

      expect(result).toEqual({ ...updatedRow, newMentions: [] });
      expect(outbox.add.mock.calls.map(([, type]) => type as unknown)).toEqual([
        'ai.index.windows',
      ]);
      expect(mention.deleteMany).not.toHaveBeenCalled();
      expect(mention.updateMany).not.toHaveBeenCalled();
      expect(mention.createMany).not.toHaveBeenCalled();
    });

    it('adds no HERE row when the text already said <!here>, only a newly named one', async () => {
      // ANN had the send's <!here>; CAT became a reader since; BOB is named by the edit.
      const { mention, repository } = mentionTransaction(
        [{ userId: ANN, kind: 'HERE' }],
        '<!here> before',
      );
      const resolve = vi.fn().mockResolvedValue([
        { userId: ANN, kind: 'HERE' },
        { userId: BOB, kind: 'USER' },
        { userId: CAT, kind: 'HERE' },
      ]);

      const result = await repository.update(
        CHANNEL,
        row.id,
        AUTHOR,
        'edited',
        1,
        allowed,
        null,
        resolve,
      );

      expect(result).toEqual({ ...updatedRow, newMentions: [{ userId: BOB, kind: 'USER' }] });
      expect(mention.createMany).toHaveBeenCalledWith({
        data: [{ userId: BOB, messageId: row.id, channelId: CHANNEL, seq: row.seq, kind: 'USER' }],
      });
      expect(mention.deleteMany).not.toHaveBeenCalled();
    });

    describe('of a thread reply (UL-841)', () => {
      const ROOT = '00000000-0000-7000-8000-000000000030';
      const reply = { seq: null, parentId: ROOT, threadSeq: 1 };

      it('re-syncs the rows, which have no channel seq, and names the root in the event', async () => {
        const { mention, repository } = mentionTransaction(
          [{ userId: ANN, kind: 'USER' }],
          'before',
          reply,
        );

        await repository.update(
          CHANNEL,
          row.id,
          AUTHOR,
          'edited',
          1,
          allowed,
          ROOT,
          vi.fn().mockResolvedValue([{ userId: BOB, kind: 'USER' }]),
        );

        expect(mention.deleteMany).toHaveBeenCalledWith({
          where: { messageId: row.id, userId: { in: [ANN] } },
        });
        expect(mention.createMany).toHaveBeenCalledWith({
          data: [{ userId: BOB, messageId: row.id, channelId: CHANNEL, seq: null, kind: 'USER' }],
        });
        expect(outbox.add).toHaveBeenCalledWith(
          expect.anything(),
          'mention.created',
          expect.objectContaining({ messageId: row.id, parentId: ROOT }),
        );
      });

      it('mentions nobody from an edited standup answer', async () => {
        const { mention, repository } = mentionTransaction([], 'before', {
          ...reply,
          kind: 'STANDUP',
        });
        const resolve = vi.fn().mockResolvedValue([{ userId: BOB, kind: 'USER' }]);

        await repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, allowed, ROOT, resolve);

        expect(mention.createMany).not.toHaveBeenCalled();
        // Its only event is the one of the AI search index (UL-392).
        expect(outbox.add.mock.calls.map(([, type]) => type as unknown)).toEqual([
          'ai.index.standup_answer',
        ]);
      });
    });

    it('removes every row when the edit mentions nobody', async () => {
      const { mention, repository } = mentionTransaction([{ userId: ANN, kind: 'HERE' }]);

      await repository.update(
        CHANNEL,
        row.id,
        AUTHOR,
        'edited',
        1,
        allowed,
        null,
        vi.fn().mockResolvedValue([]),
      );

      expect(mention.deleteMany).toHaveBeenCalledWith({
        where: { messageId: row.id, userId: { in: [ANN] } },
      });
    });
  });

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
          $executeRaw: ReturnType<typeof vi.fn>;
          message: { updateMany: ReturnType<typeof vi.fn>; findUnique: ReturnType<typeof vi.fn> };
        }
      | undefined;
    const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const findUnique = vi.fn().mockResolvedValue(updatedRow);
      capturedTx = {
        $queryRaw: vi.fn().mockImplementation(mockQueryRaw(publicChannelFacts)),
        $executeRaw: vi.fn().mockResolvedValue(0),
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
        // Channel routes never touch a thread reply (UL-242).
        parentId: null,
        authorId: AUTHOR.toLowerCase(),
        version: 1,
        deletedAt: null,
        // Nobody wrote a pull request message, so nobody edits it (UL-330).
        kind: { not: 'GITHUB' },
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
        pin: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
        mention: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
        standupAnswer: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
        $executeRaw: vi.fn().mockResolvedValue(0),
        standupSummary: { updateMany: vi.fn(), deleteMany: vi.fn() },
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
          pin: { deleteMany: ReturnType<typeof vi.fn> };
          mention: { deleteMany: ReturnType<typeof vi.fn> };
          standupAnswer: { deleteMany: ReturnType<typeof vi.fn> };
          $executeRaw: ReturnType<typeof vi.fn>;
        }
      | undefined;
    const $transaction = vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => {
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const findUnique = vi.fn().mockResolvedValue(deletedRow);
      capturedTx = {
        $queryRaw: vi.fn().mockImplementation(mockQueryRaw(publicChannelFacts)),
        message: { updateMany, findUnique },
        pin: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
        mention: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
        standupAnswer: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
        $executeRaw: vi.fn().mockResolvedValue(0),
      };
      return callback(capturedTx);
    });
    const repository = setup(vi.fn(), $transaction);

    await repository.delete(CHANNEL, row.id, AUTHOR, allowed);
    expect(capturedTx?.message.updateMany).toHaveBeenCalledWith({
      where: {
        id: row.id,
        channelId: CHANNEL,
        // Channel routes never touch a thread reply (UL-242).
        parentId: null,
        authorId: AUTHOR.toLowerCase(),
        deletedAt: null,
      },
      data: {
        deletedAt: expect.any(Date) as Date,
        deletedById: AUTHOR.toLowerCase(),
        body: '',
        bodyText: '',
        // A deleted forward drops its copy of the original text too (UL-200).
        forwardedBody: null,
        version: { increment: 1 },
      },
    });
    // The pins of the deleted message go in the same transaction (UL-248).
    expect(capturedTx?.pin.deleteMany).toHaveBeenCalledWith({ where: { messageId: row.id } });
    expect(capturedTx?.standupAnswer.deleteMany).toHaveBeenCalledWith({
      where: { messageId: row.id },
    });
    // And its mentions (UL-235), so no mention counter keeps counting it.
    expect(capturedTx?.mention.deleteMany).toHaveBeenCalledWith({ where: { messageId: row.id } });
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
          pin: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
          mention: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
          standupAnswer: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
          $executeRaw: vi.fn().mockResolvedValue(0),
          standupSummary: { updateMany: vi.fn(), deleteMany: vi.fn() },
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
        where: { id: row.id, channelId: CHANNEL, parentId: null, deletedAt: null },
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
          pin: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
          mention: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
          standupAnswer: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
          $executeRaw: vi.fn().mockResolvedValue(0),
          standupSummary: { updateMany: vi.fn(), deleteMany: vi.fn() },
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

describe('the AI search index (UL-388, UL-389, UL-390)', () => {
  const access = {
    canRead: () => true,
    canSend: () => true,
    canDelete: () => true,
    canModerate: () => false,
  };

  /** `before`: the text an edit replaces. */
  function transaction(
    type: string,
    stored: Partial<MessageRow> = {},
    count = 1,
    before = 'hello',
  ) {
    const [channels, ...rest] = publicChannelFacts;
    // DM: the caller's and the peer's workspace rows, the caller's membership, the peer.
    const direct = [
      rest[0],
      [
        { user_id: AUTHOR, role: 'MEMBER' },
        { user_id: PROJECT, role: 'MEMBER' },
      ],
      [{ role: 'MEMBER' }],
      ...(type === 'DM' ? [[{ user_id: PROJECT }]] : []),
    ];
    const deleteMany = vi.fn().mockResolvedValue({ count: 0 });
    const $executeRaw = vi.fn().mockResolvedValue(0);
    const tx = {
      $queryRaw: mockQueryRaw([
        [{ ...channels?.[0], type, project_id: type === 'PUBLIC' ? PROJECT : null }],
        ...(type === 'PUBLIC' ? rest : direct),
        // The next read of an edit, and of a send.
        [{ body: before, body_text: before, last_seq: stored.seq ?? 1n }],
      ]),
      $executeRaw,
      standupSummary: { updateMany: vi.fn(), deleteMany: vi.fn() },
      message: {
        create: vi.fn().mockResolvedValue({ ...row, ...stored }),
        updateMany: vi.fn().mockResolvedValue({ count }),
        findUnique: vi.fn().mockResolvedValue({ ...row, ...stored }),
      },
      pin: { deleteMany },
      mention: { deleteMany },
      standupAnswer: { deleteMany },
    };
    const repository = setup(
      vi.fn().mockResolvedValue(null),
      vi.fn((callback: (tx: unknown) => Promise<unknown>) => callback(tx)),
    );
    return { tx, $executeRaw, repository };
  }

  beforeEach(() => {
    outbox.add.mockClear();
  });

  it.each(['PUBLIC', 'PRIVATE'])(
    'queues the windows of a new message of a %s channel with it',
    async (type) => {
      const { tx, repository } = transaction(type, { seq: 9007199254740993n });

      await expect(
        repository.create(CHANNEL, AUTHOR, KEY, 'hello', () => true),
      ).resolves.toMatchObject({ created: true });

      expect(outbox.add.mock.calls).toEqual([
        [tx, 'ai.index.windows', { channelId: CHANNEL, seq: '9007199254740993' }],
      ]);
    },
  );

  it.each(['DM', 'GROUP'])('queues nothing for a new message of a %s', async (type) => {
    await expect(
      transaction(type).repository.create(CHANNEL, AUTHOR, KEY, 'hello', () => true),
    ).resolves.toMatchObject({ created: true });
    expect(outbox.add).not.toHaveBeenCalled();
  });

  it('queues nothing for a refused send and for a retry of a stored one', async () => {
    await expect(
      transaction('PUBLIC').repository.create(CHANNEL, AUTHOR, KEY, 'hello', () => false),
    ).resolves.toBe('forbidden');
    const retry = setup(
      vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(row),
      vi.fn().mockRejectedValue(uniqueViolation),
    );
    await expect(retry.create(CHANNEL, AUTHOR, KEY, 'hello', () => true)).resolves.toMatchObject({
      created: false,
    });
    expect(outbox.add).not.toHaveBeenCalled();
  });

  it('removes the rows and queues the windows with the delete', async () => {
    const { tx, $executeRaw, repository } = transaction('PUBLIC', { seq: 9007199254740993n });

    await repository.delete(CHANNEL, row.id, AUTHOR, access);

    expect($executeRaw).toHaveBeenCalledOnce();
    expect($executeRaw.mock.calls[0]?.[1]).toBe(row.id);
    expect(outbox.add.mock.calls).toEqual([
      [tx, 'ai.index.windows', { channelId: CHANNEL, seq: '9007199254740993' }],
    ]);
  });

  it.each([
    ['removes the rows of an edited text', 'hello', 1],
    ['keeps the rows of a text that stays the same', 'edited', 0],
  ])('%s and queues the windows', async (_name, before, removals) => {
    const { tx, $executeRaw, repository } = transaction('PUBLIC', {}, 1, before);

    await repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, access);

    expect($executeRaw).toHaveBeenCalledTimes(removals);
    expect(outbox.add.mock.calls).toEqual([
      [tx, 'ai.index.windows', { channelId: CHANNEL, seq: '1' }],
    ]);
  });

  const reply = { seq: null, parentId: KEY, threadSeq: 23 } satisfies Partial<MessageRow>;

  it.each(['PUBLIC', 'PRIVATE'])(
    'queues the thread of an edited and of a deleted reply of a %s channel, and no window',
    async (type) => {
      const edit = transaction(type, reply);
      await edit.repository.update(CHANNEL, row.id, AUTHOR, 'edited', 1, access, KEY);
      const removal = transaction(type, reply);
      await removal.repository.delete(CHANNEL, row.id, AUTHOR, access, KEY);

      const event = { channelId: CHANNEL, rootId: KEY, threadSeq: '23' };
      expect(outbox.add.mock.calls).toEqual([
        [edit.tx, 'ai.index.thread', event],
        [removal.tx, 'ai.index.thread', event],
      ]);
      expect(removal.$executeRaw).toHaveBeenCalledOnce();
    },
  );

  it('queues the windows and the thread of a root that is edited or deleted', async () => {
    const stored = { replyCount: 2 };
    await transaction('PUBLIC', stored).repository.update(
      ...([CHANNEL, row.id, AUTHOR, 'edited', 1, access] as const),
    );
    await transaction('PUBLIC', stored).repository.delete(CHANNEL, row.id, AUTHOR, access);

    const both = [
      ['ai.index.windows', { channelId: CHANNEL, seq: '1' }],
      ['ai.index.thread', { channelId: CHANNEL, rootId: row.id, threadSeq: '1' }],
    ];
    expect(outbox.add.mock.calls.map(([, ...event]) => event as unknown)).toEqual([
      ...both,
      ...both,
    ]);
  });

  it('queues only the windows of a standup post with replies: its text is in no thread', async () => {
    const stored = { kind: 'STANDUP', replyCount: 2 } as const;
    await transaction('PUBLIC', stored).repository.delete(CHANNEL, row.id, AUTHOR, access);
    expect(outbox.add.mock.calls.map(([, type]) => type as unknown)).toEqual(['ai.index.windows']);
  });

  it.each<[string, string, Partial<MessageRow>]>([
    ['a reply in a direct conversation', 'DM', reply],
    ['a direct message with replies', 'DM', { replyCount: 2 }],
    ['a direct message', 'DM', {}],
    ['a group message', 'GROUP', {}],
  ])('removes the rows of %s and queues nothing', async (_name, type, stored) => {
    const { $executeRaw, repository } = transaction(type, stored);

    await repository.delete(CHANNEL, row.id, AUTHOR, access, stored.parentId ?? null);
    expect($executeRaw).toHaveBeenCalledOnce();

    const edit = transaction(type, stored).repository;
    await edit.update(CHANNEL, row.id, AUTHOR, 'edited', 1, access, stored.parentId ?? null);
    expect(outbox.add).not.toHaveBeenCalled();
  });

  const answer = { ...reply, kind: 'STANDUP' } as const;

  it('queues the chunk of a standup answer that is edited in the thread (UL-392)', async () => {
    const { tx, $executeRaw, repository } = transaction('PUBLIC', answer);

    // The id of the URL may be in upper case; the event names the row.
    await repository.update(CHANNEL, 'FROM-URL', AUTHOR, 'edited', 1, access, answer.parentId);

    expect($executeRaw).toHaveBeenCalledOnce();
    expect(outbox.add.mock.calls).toEqual([[tx, 'ai.index.standup_answer', { messageId: row.id }]]);
  });

  it('queues nothing for an answer edited to the same text, or deleted', async () => {
    const same = transaction('PUBLIC', answer, 1, 'edited').repository;
    await same.update(CHANNEL, row.id, AUTHOR, 'edited', 1, access, answer.parentId);
    const { $executeRaw, repository } = transaction('PUBLIC', answer);
    await repository.delete(CHANNEL, row.id, AUTHOR, access, answer.parentId);

    expect($executeRaw).toHaveBeenCalledOnce();
    expect(outbox.add).not.toHaveBeenCalled();
  });

  it('answers the author of a pull request message with forbidden, not a conflict (UL-330)', async () => {
    const edit = (kind: MessageRow['kind']) =>
      transaction('PUBLIC', { kind }, 0).repository.update(
        CHANNEL,
        row.id,
        AUTHOR,
        'edited',
        1,
        access,
      );
    await expect(edit('GITHUB')).resolves.toBe('forbidden');
    await expect(edit('USER')).resolves.toBe('conflict');
  });

  it('does nothing when the delete or the edit changed no row', async () => {
    const { $executeRaw, repository } = transaction('PUBLIC', { deletedAt: new Date() }, 0);

    await repository.delete(CHANNEL, row.id, AUTHOR, access);
    await transaction('PUBLIC', { version: 2 }, 0).repository.update(
      CHANNEL,
      row.id,
      AUTHOR,
      'edited',
      1,
      access,
    );

    expect($executeRaw).not.toHaveBeenCalled();
    expect(outbox.add).not.toHaveBeenCalled();
  });
});

describe('findPullRequests (UL-330)', () => {
  it('leaves out a message that is not in the notification channel any more', async () => {
    const of = (id: string, notifyChannelId: string | null) => ({
      message: { id, channelId: CHANNEL },
      pullRequest: { number: 12, projectRepoId: 'repo', projectRepo: { notifyChannelId } },
    });
    const findMany = vi
      .fn()
      .mockResolvedValue([of('current', CHANNEL), of('former', KEY), of('no channel', null)]);
    const prisma = { pullRequestMessage: { findMany } } as unknown as PrismaService;
    const repository = new MessagesRepository(prisma, outbox as unknown as OutboxService);
    const found = await repository.findPullRequests(['current', 'former', 'no channel']);
    expect([...found]).toEqual([['current', { number: 12, projectRepoId: 'repo' }]]);
  });
});
