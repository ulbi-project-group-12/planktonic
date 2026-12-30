// UL-946: whose forwarded text may go to a model. Access, deletion and the kinds of messages are in
// the SQL: test/integration/ai-message-sources.int-spec.ts.
import { expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { AiSourcesRepository } from './ai-sources.repository.js';

it('keeps a forwarded text only of a public or private channel of the workspace', async () => {
  const rows = [
    { id: 'plain', forwardedBody: null, forwardedChannelId: null },
    { id: 'open', forwardedBody: 'words', forwardedChannelId: 'open-channel' },
    { id: 'closed', forwardedBody: 'words', forwardedChannelId: 'closed-channel' },
    { id: 'unknown', forwardedBody: 'words', forwardedChannelId: null },
  ];
  const findChannels = vi.fn().mockResolvedValue([{ id: 'open-channel' }]);
  const repository = new AiSourcesRepository({
    message: { findMany: () => Promise.resolve(rows) },
    channel: { findMany: findChannels },
  } as unknown as PrismaService);

  expect(await repository.findSourceMessages('w', ['c'], ['any'])).toEqual([
    { id: 'plain', forwardedBody: null },
    { id: 'open', forwardedBody: 'words' },
    { id: 'closed', forwardedBody: null },
    { id: 'unknown', forwardedBody: null },
  ]);
  expect(findChannels).toHaveBeenCalledExactlyOnceWith({
    where: {
      id: { in: ['open-channel', 'closed-channel'] },
      type: { in: ['PUBLIC', 'PRIVATE'] },
      workspace: { id: 'w' },
    },
    select: { id: true },
  });
});

it('counts what was not deleted after a position, and lists the newest that may be a source (UL-405)', async () => {
  const count = vi.fn().mockResolvedValue(3);
  const findMany = vi.fn().mockResolvedValue([
    { id: 'b', seq: 9n, replyCount: 1 },
    { id: 'a', seq: 7n, replyCount: 0 },
  ]);
  const repository = new AiSourcesRepository({
    message: { count, findMany },
  } as unknown as PrismaService);

  expect(await repository.findMissedMessages('c', 5n, 2)).toEqual({
    total: 3,
    newest: [
      { id: 'b', seq: 9n, replyCount: 1 },
      { id: 'a', seq: 7n, replyCount: 0 },
    ],
  });
  const missed = { channelId: 'c', seq: { gt: 5n }, deletedAt: null };
  expect(count).toHaveBeenCalledExactlyOnceWith({ where: missed });
  expect(findMany).toHaveBeenCalledExactlyOnceWith({
    where: { ...missed, kind: { in: ['USER', 'STANDUP'] } },
    orderBy: { seq: 'desc' },
    take: 2,
    // Never a text: it would be older than the check of access.
    select: { id: true, seq: true, replyCount: true },
  });
});
