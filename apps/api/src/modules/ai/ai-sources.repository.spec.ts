// UL-946: whose forwarded text may go to a model. Access, deletion and the kinds of messages are in
// the SQL: test/integration/ai-message-sources.int-spec.ts.
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { AiSourcesRepository } from './ai-sources.repository.js';
import { buildTaskDraftsPrompt } from './handlers/task-drafts.prompt.js';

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

describe('what a reader missed after a position (UL-405)', () => {
  const row = (id: string, seq: bigint) => ({ id, seq, replyCount: 1 });
  const after = { channelId: 'c', seq: { gt: 5n }, deletedAt: null };
  const others = { ...after, authorId: { not: 'me' } };
  const list = (where: object, take: number) => ({
    where: { ...where, kind: { in: ['USER', 'STANDUP'] } },
    orderBy: { seq: 'desc' },
    take,
    // Never a text: it would be older than the check of access.
    select: { id: true, seq: true, replyCount: true },
  });
  function setup(...lists: ReturnType<typeof row>[][]) {
    const count = vi.fn().mockResolvedValue(7);
    const findMany = vi.fn();
    for (const rows of lists) findMany.mockResolvedValueOnce(rows);
    const repository = new AiSourcesRepository({
      message: { count, findMany },
    } as unknown as PrismaService);
    return { count, findMany, find: () => repository.findMissedMessages('me', 'c', 5n, 3) };
  }

  it("counts other people's, and lists the reader's own in the room that is left", async () => {
    const { count, findMany, find } = setup([row('b', 9n), row('a', 7n)], [row('mine', 10n)]);

    expect(await find()).toEqual({
      total: 7,
      messages: [
        { ...row('b', 9n), own: false },
        { ...row('a', 7n), own: false },
        { ...row('mine', 10n), own: true },
      ],
    });
    // A message about a pull request counts whoever signs it (UL-1044), and is in neither list.
    expect(count.mock.calls).toEqual([
      [{ where: { ...after, OR: [{ authorId: { not: 'me' } }, { kind: 'GITHUB' }] } }],
    ]);
    expect(findMany.mock.calls).toEqual([
      [list(others, 3)],
      [list({ ...after, authorId: 'me' }, 1)],
    ]);
  });

  it.each([
    ['nothing was missed', []],
    ['there is no room', [row('c', 9n), row('b', 8n), row('a', 7n)]],
  ])("does not look for the reader's own when %s", async (_name, missed) => {
    const { findMany, find } = setup(missed);
    expect((await find()).messages).toHaveLength(missed.length);
    expect(findMany).toHaveBeenCalledOnce();
  });
});

it('reads a thread of replies with nothing to send a limited number of times (UL-935)', async () => {
  const empty = (threadSeq: number) => ({
    id: String(threadSeq),
    body: ' ',
    forwardedBody: null,
    forwardedChannelId: null,
    author: { id: 'a', name: 'Anna' },
    threadSeq,
  });
  let next = 1_000;
  const findMany = vi.fn(() => Promise.resolve([empty(next--), empty(next--)]));
  const repository = new AiSourcesRepository({
    message: {
      findFirst: () => Promise.resolve({ ...empty(0), kind: 'USER' }),
      findMany,
    },
    channel: { findMany: () => Promise.resolve([]) },
  } as unknown as PrismaService);

  await expect(repository.findThread('c', 'root', 2)).resolves.toEqual({
    root: null,
    newestReplies: [],
    cut: true,
  });
  expect(findMany).toHaveBeenCalledTimes(10);
});

it('says in the prompt that replies beyond the limit of reads are left out (UL-935)', async () => {
  const author = { id: 'a', name: 'Anna' };
  const row = (threadSeq: number) => ({
    id: String(threadSeq),
    body: threadSeq === 1 ? 'The oldest' : threadSeq === 1_200 ? 'The newest' : ' ',
    forwardedBody: null,
    forwardedChannelId: null,
    author,
    threadSeq,
  });
  const replies = Array.from({ length: 1_200 }, (_, n) => row(1_200 - n));
  const repository = new AiSourcesRepository({
    message: {
      findFirst: () => Promise.resolve({ ...row(0), body: 'The root', kind: 'USER' }),
      findMany: ({ where, take }: { where: { threadSeq: { lt?: number } }; take: number }) =>
        Promise.resolve(
          replies
            .filter(({ threadSeq }) => threadSeq < (where.threadSeq.lt ?? Infinity))
            .slice(0, take),
        ),
    },
    channel: { findMany: () => Promise.resolve([]) },
  } as unknown as PrismaService);

  const thread = await repository.findThread('c', 'root', 101);
  expect(thread).toMatchObject({ newestReplies: [{ body: 'The newest' }], cut: true });
  const prompt = buildTaskDraftsPrompt(thread!, []).messages[1]!.content;
  expect(prompt).toContain('Some replies between source 1 and source 2 are left out.');
  expect(prompt).not.toContain('The oldest');
});

it('says nothing is left out of a thread that was read to its end', async () => {
  const repository = new AiSourcesRepository({
    message: {
      findFirst: () =>
        Promise.resolve({
          ...{ id: 'root', body: 'The root', forwardedBody: null, forwardedChannelId: null },
          ...{ author: { id: 'a', name: 'Anna' }, kind: 'USER' },
        }),
      findMany: () => Promise.resolve([]),
    },
    channel: { findMany: () => Promise.resolve([]) },
  } as unknown as PrismaService);

  await expect(repository.findThread('c', 'root', 2)).resolves.toMatchObject({ cut: false });
});
