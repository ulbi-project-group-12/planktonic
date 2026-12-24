import type { Job, Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { NotificationService } from './notification.service.js';
import { ThreadDigestProcessor } from './thread-digest.processor.js';
import type { DigestThread, ThreadDigestRepository } from './thread-digest.repository.js';

const ANN = '0193b3a0-7c1e-7000-8000-0000000000a1';
const BOB = '0193b3a0-7c1e-7000-8000-0000000000b2';
const GONE = '0193b3a0-7c1e-7000-8000-0000000000c3';
const WORKSPACE = '0193b3a0-7c1e-7000-8000-000000000010';
const CHANNEL = '0193b3a0-7c1e-7000-8000-000000000011';
const ROOT = '0193b3a0-7c1e-7000-8000-000000000020';
const REPLY = '0193b3a0-7c1e-7000-8000-000000000021';

const thread: DigestThread = {
  channelId: CHANNEL,
  workspaceId: WORKSPACE,
  replies: [{ id: REPLY, authorId: BOB, threadSeq: 4 }],
  participants: new Map([
    [ANN, 0],
    [BOB, 4],
    [GONE, 2],
  ]),
};

function setup(found: DigestThread | null = thread) {
  const add = vi.fn().mockResolvedValue({});
  const levels = new Map();
  const notify = vi.fn().mockResolvedValue('created');
  const channelLevels = vi.fn().mockResolvedValue(levels);
  const filterChannelReaders = vi.fn().mockResolvedValue([ANN, BOB]);
  const recipients = vi.fn((_tx: unknown, _rootId: string, from: DigestThread) =>
    Promise.resolve(
      [...from.participants].map(([userId, seenThreadSeq]) => ({
        userId,
        seenThreadSeq,
        mentionedIn: new Set<string>(),
      })),
    ),
  );
  const tx = {};
  const readThread = vi.fn().mockResolvedValue(found);
  const withThreadLock = vi.fn((_rootId: string, work: (client: object) => unknown) => work(tx));
  const events = { publishNew: vi.fn().mockResolvedValue(undefined) };
  const processor = new ThreadDigestProcessor(
    { add } as unknown as Queue,
    { notify, channelLevels } as unknown as NotificationService,
    { withThreadLock, readThread, recipients } as unknown as ThreadDigestRepository,
    { filterChannelReaders } as unknown as AccessService,
    events as unknown as ConstructorParameters<typeof ThreadDigestProcessor>[4],
  );
  const run = (name: string, data: object) =>
    processor.process({ id: 'job', name, data } as unknown as Job);
  return {
    add,
    notify,
    levels,
    channelLevels,
    filterChannelReaders,
    readThread,
    recipients,
    withThreadLock,
    tx,
    events,
    run,
  };
}

describe('ThreadDigestProcessor (UL-347)', () => {
  it('opens a fixed window: one delayed job per thread, run after its deduplication ends', async () => {
    const { add, notify, run } = setup();

    await run('reply', { rootMessageId: ROOT, replyId: REPLY });

    expect(add).toHaveBeenCalledExactlyOnceWith(
      'digest',
      { rootMessageId: ROOT, firstReplyId: REPLY },
      expect.objectContaining({
        deduplication: { id: `thread:${ROOT}`, ttl: 600_000 },
        delay: 605_000,
        attempts: 8,
        backoff: { type: 'exponential', delay: 5_000 },
      }),
    );
    expect(notify).not.toHaveBeenCalled();
  });

  it('notifies the people of the thread who still read the channel, keyed by the window', async () => {
    const { notify, levels, filterChannelReaders, tx, run } = setup();

    await expect(run('digest', { rootMessageId: ROOT, firstReplyId: REPLY })).resolves.toEqual({
      created: 1,
    });

    expect(filterChannelReaders).toHaveBeenCalledWith(CHANNEL, [ANN, GONE], tx);
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      {
        userId: ANN,
        actorId: null,
        workspaceId: WORKSPACE,
        type: 'thread_replies',
        entityType: 'MESSAGE',
        entityId: ROOT,
        payload: {
          channelId: CHANNEL,
          rootMessageId: ROOT,
          count: 1,
          firstReplyId: REPLY,
          lastReplyId: REPLY,
          lastThreadSeq: 4,
          authorIds: [BOB],
        },
        dedupeKey: `thread:${ROOT}:${REPLY}`,
        groupKey: `thread:${ROOT}`,
        channelId: CHANNEL,
      },
      levels,
      tx,
    );
  });

  it('reads and writes in the transaction that holds the lock of the thread, access last', async () => {
    const s = setup();

    await s.run('digest', { rootMessageId: ROOT, firstReplyId: REPLY });

    expect(s.withThreadLock).toHaveBeenCalledExactlyOnceWith(ROOT, expect.any(Function));
    expect(s.readThread).toHaveBeenCalledWith(s.tx, ROOT, REPLY);
    expect(s.recipients).toHaveBeenCalledWith(s.tx, ROOT, thread);
    expect(s.channelLevels).toHaveBeenCalledWith(CHANNEL, [ANN, GONE], s.tx);
    const access = s.filterChannelReaders.mock.invocationCallOrder[0]!;
    expect(access).toBeGreaterThan(s.channelLevels.mock.invocationCallOrder[0]!);
    expect(access).toBeLessThan(s.notify.mock.invocationCallOrder[0]!);
  });

  it('announces the digests only after the transaction has committed', async () => {
    const { events, withThreadLock, tx, run } = setup();
    withThreadLock.mockImplementation(async (_rootId, work) => {
      const created = await work(tx);
      // Still inside the transaction: the rows may yet be rolled back.
      expect(events.publishNew).not.toHaveBeenCalled();
      return created;
    });

    await run('digest', { rootMessageId: ROOT, firstReplyId: REPLY });

    expect(events.publishNew).toHaveBeenCalledExactlyOnceWith([
      { userId: ANN, dedupeKey: `thread:${ROOT}:${REPLY}` },
    ]);
  });

  it('announces nothing when the transaction rolls back', async () => {
    const { events, notify, withThreadLock, tx, run } = setup();
    withThreadLock.mockImplementation(async (_rootId, work) => {
      await work(tx);
      throw new Error('commit failed');
    });

    await expect(run('digest', { rootMessageId: ROOT, firstReplyId: REPLY })).rejects.toThrow(
      'commit failed',
    );

    expect(notify).toHaveBeenCalledOnce();
    expect(events.publishNew).not.toHaveBeenCalled();
  });

  it('keys a digest by the first reply the person has not seen, not by the window', async () => {
    const earlier = '0193b3a0-7c1e-7000-8000-000000000019';
    const { notify, run } = setup({
      ...thread,
      replies: [{ id: earlier, authorId: BOB, threadSeq: 3 }, ...thread.replies],
    });

    await run('digest', { rootMessageId: ROOT, firstReplyId: REPLY });

    expect(notify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userId: ANN,
        dedupeKey: `thread:${ROOT}:${earlier}`,
        payload: expect.objectContaining({ count: 2, firstReplyId: earlier }) as unknown,
      }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('notifies nobody about a thread that is gone', async () => {
    const { notify, run } = setup(null);

    await expect(run('digest', { rootMessageId: ROOT, firstReplyId: REPLY })).resolves.toEqual({
      created: 0,
    });
    expect(notify).not.toHaveBeenCalled();
  });

  it('fails on a job it does not know', async () => {
    await expect(setup().run('other', {})).rejects.toThrow('Unknown job other');
  });
});
