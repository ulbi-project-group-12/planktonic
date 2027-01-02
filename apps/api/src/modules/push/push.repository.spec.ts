import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { type PushMessage, PushRepository } from './push.repository.js';

const message: PushMessage = {
  id: 'message-1',
  channelId: 'channel-1',
  seq: 7n,
  authorId: 'ada',
  authorName: 'Ada',
  bodyText: 'hello',
  createdAt: new Date(),
  channel: { type: 'GROUP', name: null, workspaceId: 'ws-1', archived: false },
};

const member = (userId: string, user: object = {}, archivedAt: Date | null = null) => ({
  userId,
  channel: { archivedAt },
  user: {
    dndUntil: null,
    tz: 'UTC',
    workHours: null,
    locale: null as string | null,
    channelReadStates: [] as { lastReadSeq: bigint }[],
    mentions: [] as { id: string }[],
    ...user,
  },
});

function setup(rows: ReturnType<typeof member>[]) {
  const findMany = vi.fn().mockResolvedValue(rows);
  const repository = new PushRepository({
    channelMember: { findMany },
  } as unknown as PrismaService);
  return { repository, findMany };
}

describe('PushRepository.findFacts', () => {
  it('asks only for active members of the channel who are still in the workspace', async () => {
    const { repository, findMany } = setup([]);

    expect(await repository.findFacts(message, ['bob'])).toEqual(new Map());
    expect(findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: {
          channelId: 'channel-1',
          userId: { in: ['bob'] },
          user: { deactivatedAt: null, workspaceMemberships: { some: { workspaceId: 'ws-1' } } },
        },
      }),
    );
  });

  it('reads the pointer of this channel and the mention of this message only', async () => {
    const { repository, findMany } = setup([]);

    await repository.findFacts(message, ['bob']);
    const [{ select }] = findMany.mock.calls[0] as [{ select: { user: { select: object } } }];
    expect(select.user.select).toMatchObject({
      channelReadStates: { where: { channelId: 'channel-1' } },
      mentions: { where: { messageId: 'message-1' } },
    });
  });

  it.each([
    ['nothing was ever read', [], false],
    ['the pointer is one message short', [{ lastReadSeq: 6n }], false],
    ['the pointer is at the message', [{ lastReadSeq: 7n }], true],
    ['the pointer is past the message', [{ lastReadSeq: 8n }], true],
  ])('tells whether it is read when %s', async (_name, channelReadStates, read) => {
    const { repository } = setup([member('bob', { channelReadStates })]);

    expect((await repository.findFacts(message, ['bob'])).get('bob')).toMatchObject({ read });
  });

  it('passes on the settings, the mention, the author and the archive', async () => {
    const workHours = { days: [1, 2], start: '09:00', end: '18:00' };
    const dndUntil = new Date();
    const { repository } = setup([
      member('ada', {}, new Date()),
      member('bob', { dndUntil, tz: 'Asia/Tokyo', workHours, mentions: [{ id: 'mention-1' }] }),
    ]);

    const facts = await repository.findFacts(message, ['ada', 'bob']);
    expect(facts.get('ada')).toMatchObject({ isAuthor: true, archived: true, mentioned: false });
    expect(facts.get('bob')).toEqual({
      isAuthor: false,
      archived: false,
      mentioned: true,
      read: false,
      dndUntil,
      tz: 'Asia/Tokyo',
      workHours,
      locale: 'en',
    });
  });

  it.each([
    [null, 'en'],
    ['ru', 'ru'],
  ])('reads the language to write in: %s gives %s', async (locale, expected) => {
    const { repository } = setup([member('bob', { locale })]);

    expect((await repository.findFacts(message, ['bob'])).get('bob')).toMatchObject({
      locale: expected,
    });
  });
});
