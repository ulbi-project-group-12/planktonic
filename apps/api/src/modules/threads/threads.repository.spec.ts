import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { OutboxService } from '../../core/outbox/outbox.service.js';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { MessagesRepository } from '../messages/messages.repository.js';
import { ThreadsRepository } from './threads.repository.js';

const CHANNEL = '00000000-0000-7000-8000-000000000001';
const AUTHOR = '00000000-0000-7000-8000-000000000002';
const ROOT = '00000000-0000-7000-8000-00000000000a';
const REPLY = '00000000-0000-7000-8000-000000000003';
const KEY = '019a8f00-0000-7000-8000-000000000004';

const outbox = { add: vi.fn().mockResolvedValue({ id: 'outbox-id' }) };

/** The two repositories over a transaction that stores the 23rd reply; the SQL has its own specs. */
function setup(type: string) {
  const channel = { id: CHANNEL, type, workspaceId: 'w', projectId: 'p', archivedAt: null };
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ reply_count: 23, last_reply_at: new Date() }]),
    message: {
      create: vi.fn(({ data }: { data: object }) =>
        Promise.resolve({ id: REPLY, seq: null, replyCount: 0, ...data, kind: 'USER' }),
      ),
    },
  };
  const prisma = {
    $transaction: (run: (client: unknown) => Promise<unknown>) => run(tx),
  } as unknown as PrismaService;
  const messages = new MessagesRepository(prisma, outbox as unknown as OutboxService);
  vi.spyOn(messages, 'readSendFacts').mockResolvedValue({ channel } as never);
  const threads = new ThreadsRepository(prisma, messages, outbox as unknown as OutboxService);
  const reply = (canSend = true) =>
    threads.createReply(...([CHANNEL, ROOT, AUTHOR, KEY, 'hello', () => canSend] as const), () =>
      Promise.resolve([]),
    );
  return { tx, threads, reply };
}

const indexEvents = () =>
  outbox.add.mock.calls.filter(([, type]) => String(type).startsWith('ai.index.'));

describe('a new reply in the AI search index (UL-390)', () => {
  beforeEach(() => {
    outbox.add.mockClear();
  });

  it.each(['PUBLIC', 'PRIVATE'])(
    'queues its thread in the transaction of the reply, in a %s channel',
    async (type) => {
      const { tx, reply } = setup(type);

      await expect(reply()).resolves.toMatchObject({ created: true });

      expect(indexEvents()).toEqual([
        [tx, 'ai.index.thread', { channelId: CHANNEL, rootId: ROOT, threadSeq: '23' }],
      ]);
    },
  );

  it.each(['DM', 'GROUP'])('queues nothing in a %s', async (type) => {
    await expect(setup(type).reply()).resolves.toMatchObject({ created: true });
    expect(indexEvents()).toEqual([]);
  });

  it('queues nothing for a refused reply', async () => {
    await expect(setup('PUBLIC').reply(false)).resolves.toBe('forbidden');
    expect(outbox.add).not.toHaveBeenCalled();
  });

  it('queues nothing from the insert that a standup answer shares', async () => {
    const { tx, threads } = setup('PUBLIC');
    const answer = { channelId: CHANNEL, rootId: ROOT, authorId: AUTHOR, clientMsgId: KEY };
    await threads.insertReplyIn(tx as never, {
      ...{ ...answer, body: 'hello', bodyText: 'hello' },
      kind: 'STANDUP',
    });
    expect(outbox.add).not.toHaveBeenCalled();
  });
});
