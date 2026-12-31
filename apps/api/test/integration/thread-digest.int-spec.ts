// Thread digests (UL-347) against a real Postgres and Redis. Run with `pnpm test:integration`.
//
// The key properties: replies in one thread within the window become one notification per person, for
// the author of the root and for everyone who replied before; nobody hears of their own reply, of one
// they were mentioned in, or twice of the same one; what is gone, closed or muted when the window
// ends is not told.
//
// Time is controlled, not waited for: the end of a window is its deduplication key removed and its
// delayed job run by hand. No worker runs here.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { type Job, Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ListNotificationsResponse,
  MessageResponse,
  mentionToken,
  type NotificationLevel,
  ThreadRepliesNotificationPayload,
  ThreadReplyResponse,
} from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import { MentionCreatedPayloadSchema } from '../../src/core/outbox/outbox-events.js';
import { OutboxRepository } from '../../src/core/outbox/outbox.repository.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { MentionNotificationProcessor } from '../../src/modules/notifications/mention-notification.processor.js';
import type { NotificationEventsService } from '../../src/modules/notifications/notification-events.service.js';
import { NotificationLevelRepository } from '../../src/modules/notifications/notification-level.repository.js';
import { NotificationService } from '../../src/modules/notifications/notification.service.js';
import { NotificationsRepository } from '../../src/modules/notifications/notifications.repository.js';
import { ThreadDigestProcessor } from '../../src/modules/notifications/thread-digest.processor.js';
import { ThreadDigestRepository } from '../../src/modules/notifications/thread-digest.repository.js';
import { authorization, deleteReply, postMessage, postReply } from './support/http.js';
import { useStand } from './support/stand.js';
import { waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

let queue: Queue;

beforeEach(() => {
  queue = new Queue(QUEUES.notifyDigest, { connection: { url: process.env.REDIS_URL! } });
});

afterEach(async () => {
  await queue.close();
});

/** `afterChoice` runs once the digest's recipients are chosen, before any of them is written. */
function processors(afterChoice?: () => Promise<void>) {
  const prisma = stand.prisma as unknown as PrismaService;
  const digests = new ThreadDigestRepository(prisma);
  if (afterChoice) {
    const choose = digests.recipients.bind(digests);
    digests.recipients = async (...args) => {
      const chosen = await choose(...args);
      await afterChoice();
      return chosen;
    };
  }
  const repository = new NotificationsRepository(prisma);
  const service = new NotificationService(
    repository,
    new NotificationLevelRepository(prisma),
    new OutboxService(new OutboxRepository(prisma)),
  );
  // Events are covered in notifications.int-spec; here the announce is a no-op.
  const events = { publishNew: () => Promise.resolve() } as unknown as NotificationEventsService;
  return {
    mention: new MentionNotificationProcessor(service, repository, events),
    digest: new ThreadDigestProcessor(
      queue,
      service,
      digests,
      stand.apps[0]!.get(AccessService),
      events,
    ),
  };
}

/** A PRIVATE channel with `root`, `ann`, `bob` and `cat`, and a message of `root` in it. */
async function team() {
  const unique = randomUUID().slice(0, 8);
  const [root, ann, bob, cat] = await Promise.all(
    ['root', 'ann', 'bob', 'cat'].map(async (name) => {
      const { id } = await stand.prisma.user.create({
        data: {
          emailVerifiedAt: new Date(),
          name,
          email: `${name}-${unique}@users.invalid`,
          passwordHash: '!',
        },
        select: { id: true },
      });
      return id;
    }),
  );
  const people = [root!, ann!, bob!, cat!];
  const members = { create: people.map((userId) => ({ userId, role: 'MEMBER' as const })) };
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `ul347-${unique}`,
      slug: `ul347-${unique}`,
      members,
      projects: { create: { key: 'WEB', name: 'Website', members } },
    },
    include: { projects: { select: { id: true } } },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      type: 'PRIVATE',
      name: 'general',
      createdById: root!,
      workspaceId: workspace.id,
      projectId: workspace.projects[0]!.id,
      members,
    },
    select: { id: true },
  });
  const sent = await postMessage(stand.apps[0]!, channel.id, 'root', undefined, root);
  expect(sent.status).toBe(201);
  const rootId = MessageResponse.parse(await sent.json()).id;
  const projectId = workspace.projects[0]!.id;
  return { channelId: channel.id, projectId, rootId, root: root!, ann: ann!, bob: bob!, cat: cat! };
}

type Team = Awaited<ReturnType<typeof team>>;

/** Replies as `userId` and relays the outbox events of the reply, as the worker would. */
async function reply({ channelId, rootId }: Team, userId: string, body = 'hello') {
  const response = await postReply(stand.apps[0]!, channelId, rootId, body, undefined, userId);
  expect(response.status).toBe(201);
  await relay();
  return ThreadReplyResponse.parse(await response.json());
}

async function relay() {
  const { mention, digest } = processors();
  const rows = await stand.prisma.outbox.findMany({
    // The root and the replies wrote events for the AI search index as well, and every notification
    // one for its delivery (UL-356).
    where: {
      processedAt: null,
      type: { notIn: ['ai.index.windows', 'ai.index.thread', 'notification.created'] },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  for (const { id, type, payload } of rows) {
    if (type === 'mention.created') {
      const data = MentionCreatedPayloadSchema.parse(payload);
      await mention.process({ id, data } as Parameters<typeof mention.process>[0]);
    } else {
      expect(type).toBe('thread.reply.created');
      await digest.process({ id, name: 'reply', data: payload } as unknown as Job);
    }
    await stand.prisma.outbox.update({ where: { id }, data: { processedAt: new Date() } });
  }
}

/** Ends the open window: 10 minutes pass, its key expires and its job runs, `times` times. */
async function endWindow({ rootId }: Team, times = 1) {
  const jobs = await queue.getDelayed();
  expect(jobs).toHaveLength(1);
  await queue.removeDeduplicationKey(`thread:${rootId}`);
  for (let run = 0; run < times; run += 1) await processors().digest.process(jobs[0]!);
  await jobs[0]!.remove();
}

/** The counts of the user's digests, oldest first. */
async function digests(userId: string) {
  const rows = await stand.prisma.notification.findMany({
    where: { userId, type: 'thread_replies' },
    orderBy: { id: 'asc' },
  });
  return rows.map(({ payload }) => ThreadRepliesNotificationPayload.parse(payload).count);
}

async function setLevel({ channelId }: Team, userId: string, level: NotificationLevel) {
  await stand.prisma.notificationPref.create({
    data: { userId, scopeType: 'CHANNEL', scopeId: channelId, level },
  });
}

describe('thread digests (UL-347)', () => {
  it('turns three replies into one notification for the root author and an earlier replier', async () => {
    const t = await team();
    await reply(t, t.ann);
    await endWindow(t);
    expect(await digests(t.root)).toEqual([1]);

    const first = await reply(t, t.bob);
    await reply(t, t.bob);
    const last = await reply(t, t.bob);
    const [job] = await queue.getDelayed();
    expect(await queue.getDelayedCount()).toBe(1);
    expect(job?.data).toEqual({ rootMessageId: t.rootId, firstReplyId: first.id });
    expect(job?.opts.delay).toBeGreaterThan(600_000);
    await endWindow(t);

    expect(await digests(t.root)).toEqual([1, 3]);
    expect(await digests(t.ann)).toEqual([3]);
    // The author of the replies, and someone who only reads the channel.
    expect(await digests(t.bob)).toEqual([]);
    expect(await digests(t.cat)).toEqual([]);

    const app = stand.apps[0]!;
    const listed = await fetch(`${await app.getUrl()}/api/notifications`, {
      headers: { authorization: await authorization(app, t.ann) },
    });
    expect(ListNotificationsResponse.parse(await listed.json()).items).toMatchObject([
      {
        type: 'thread_replies',
        entityId: t.rootId,
        groupKey: `thread:${t.rootId}`,
        actor: null,
        payload: { firstReplyId: first.id, lastReplyId: last.id, authorIds: [t.bob] },
        message: { id: t.rootId, channelId: t.channelId },
      },
    ]);
  });

  it('counts for each replier only what others wrote after their own last reply', async () => {
    const t = await team();
    await reply(t, t.ann);
    await reply(t, t.bob);
    await reply(t, t.root);
    await reply(t, t.ann);
    await endWindow(t);

    expect(await digests(t.root)).toEqual([1]);
    expect(await digests(t.bob)).toEqual([2]);
    expect(await digests(t.ann)).toEqual([]);
  });

  it('tells nobody when the root author replies alone', async () => {
    const t = await team();
    await reply(t, t.root);
    await endWindow(t);

    expect(await stand.prisma.notification.count()).toBe(0);
  });

  it('writes one row per person however often the job runs, at once too', async () => {
    const t = await team();
    await reply(t, t.ann);
    const [job] = await queue.getDelayed();
    await Promise.all([processors().digest.process(job!), processors().digest.process(job!)]);
    await endWindow(t, 2);

    expect(await digests(t.root)).toEqual([1]);
  });

  it('makes a new notification for a reply after the window, without the ones already told', async () => {
    const t = await team();
    await reply(t, t.ann);
    await reply(t, t.ann);
    await reply(t, t.ann);
    await endWindow(t);
    await reply(t, t.ann);
    await endWindow(t);

    expect(await digests(t.root)).toEqual([3, 1]);
  });

  it('does not count a reply twice when it was relayed after its window had ended', async () => {
    const t = await team();
    await reply(t, t.ann);
    // Committed while the first window's job was still to run, its event relayed after the key expired.
    await queue.removeDeduplicationKey(`thread:${t.rootId}`);
    await reply(t, t.ann);
    const jobs = await queue.getDelayed();
    expect(jobs).toHaveLength(2);
    for (const job of jobs) await processors().digest.process(job);

    expect(await digests(t.root)).toEqual([2]);
  });

  it('counts no deleted reply, and tells nothing when all are deleted', async () => {
    const t = await team();
    const app = stand.apps[0]!;
    const first = await reply(t, t.ann);
    await reply(t, t.ann);
    expect((await deleteReply(app, t.channelId, t.rootId, first.id, t.ann)).status).toBe(200);
    await endWindow(t);
    expect(await digests(t.root)).toEqual([1]);

    const gone = await reply(t, t.ann);
    expect((await deleteReply(app, t.channelId, t.rootId, gone.id, t.ann)).status).toBe(200);
    await endWindow(t);
    expect(await digests(t.root)).toEqual([1]);
  });

  it('takes a deleted reply of one’s own as taking part, and as having seen the thread', async () => {
    const t = await team();
    const app = stand.apps[0]!;
    const remove = async (userId: string) => {
      const { id } = await reply(t, userId);
      expect((await deleteReply(app, t.channelId, t.rootId, id, userId)).status).toBe(200);
    };
    await reply(t, t.bob);
    await reply(t, t.ann);
    await remove(t.bob);
    await endWindow(t);
    expect(await digests(t.root)).toEqual([2]);
    expect(await digests(t.bob)).toEqual([]);

    await remove(t.cat);
    await reply(t, t.ann);
    await endWindow(t);
    expect(await digests(t.cat)).toEqual([1]);
    expect(await digests(t.bob)).toEqual([1]);
    expect(await digests(t.root)).toEqual([2, 1]);
  });

  it('tells of a reply whose mention was never delivered, once its attempts are over', async () => {
    const t = await team();
    const app = stand.apps[0]!;
    const body = `${mentionToken(t.root)} look`;
    expect((await postReply(app, t.channelId, t.rootId, body, undefined, t.ann)).status).toBe(201);
    await stand.prisma.outbox.deleteMany({ where: { type: 'mention.created' } });
    await relay();
    const [job] = await queue.getDelayed();
    await processors().digest.process(job!);
    expect(await digests(t.root)).toEqual([]);

    await stand.prisma.mention.updateMany({
      data: { createdAt: new Date(Date.now() - 5 * 60 * 1000) },
    });
    await endWindow(t);
    expect(await digests(t.root)).toEqual([1]);
  });

  it('sends a mention at once and leaves that reply out of the person’s digest', async () => {
    const t = await team();
    await reply(t, t.bob);
    await reply(t, t.ann, `${mentionToken(t.root)} look`);

    const before = await stand.prisma.notification.findMany();
    expect(before).toMatchObject([{ userId: t.root, type: 'mention' }]);
    await endWindow(t);

    expect(await digests(t.root)).toEqual([1]);
    expect(await digests(t.bob)).toEqual([1]);
  });

  it('tells nothing to someone removed from the channel before the window ended', async () => {
    const t = await team();
    await reply(t, t.bob);
    await reply(t, t.ann);
    await stand.prisma.channelMember.deleteMany({
      where: { channelId: t.channelId, userId: t.root },
    });
    await endWindow(t);

    expect(await digests(t.root)).toEqual([]);
    expect(await digests(t.bob)).toEqual([1]);
  });

  it('tells nothing to someone removed while the digest was being written', async () => {
    const t = await team();
    await reply(t, t.bob);
    await reply(t, t.ann);
    const [job] = await queue.getDelayed();
    await processors(async () => {
      await stand.prisma.channelMember.deleteMany({
        where: { channelId: t.channelId, userId: t.root },
      });
    }).digest.process(job!);

    expect(await digests(t.root)).toEqual([]);
    expect(await digests(t.bob)).toEqual([1]);
  });

  it('tells of a reply that came during a digest in the next one, run at the same time', async () => {
    const t = await team();
    await reply(t, t.ann);
    const [job] = await queue.getDelayed();
    let second: Promise<unknown> | undefined;
    let ended = false;
    await processors(async () => {
      // Sending does not wait for the digest that is being written.
      await reply(t, t.ann);
      second = processors()
        .digest.process(job!)
        .finally(() => {
          ended = true;
        });
      // It waits for the first one; without the lock it would run to its end here.
      await waitFor(async () => {
        const waiting = await stand.prisma.$queryRaw<unknown[]>`
          SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        expect(ended || waiting.length > 0).toBe(true);
      });
    }).digest.process(job!);
    await second;

    expect(await digests(t.root)).toEqual([1, 1]);
  });

  it('obeys the level of the channel (UL-348)', async () => {
    const t = await team();
    await reply(t, t.bob);
    await reply(t, t.ann);
    await setLevel(t, t.root, 'MENTIONS');
    await setLevel(t, t.bob, 'NONE');
    await endWindow(t);

    expect(await stand.prisma.notification.count()).toBe(0);
  });

  it('obeys the level of the project where the channel has none (UL-349)', async () => {
    const t = await team();
    await reply(t, t.bob);
    await reply(t, t.ann, `hi ${mentionToken(t.root)}`);
    await stand.prisma.notificationPref.createMany({
      data: [t.root, t.bob].map((userId) => ({
        userId,
        scopeType: 'PROJECT' as const,
        scopeId: t.projectId,
        level: 'MENTIONS' as const,
      })),
    });
    await setLevel(t, t.bob, 'ALL');
    await endWindow(t);

    // The project keeps the digest back; Bob's channel level lets his through.
    expect(await digests(t.root)).toEqual([]);
    expect(await digests(t.bob)).toEqual([1]);
    expect(await stand.prisma.notification.count({ where: { userId: t.root } })).toBe(1);
  });

  it('writes no event for a retried or a refused reply', async () => {
    const t = await team();
    const app = stand.apps[0]!;
    const key = randomUUIDv7();
    const send = (userId: string) => postReply(app, t.channelId, t.rootId, 'hello', key, userId);
    const retried = await Promise.all([send(t.ann), send(t.ann)]);
    expect(retried.map(({ ok }) => ok)).toEqual([true, true]);
    // Refused: someone who cannot read the PRIVATE channel, then anyone once it is archived.
    await stand.prisma.channelMember.deleteMany({
      where: { channelId: t.channelId, userId: t.cat },
    });
    expect((await send(t.cat)).status).toBe(404);
    await stand.prisma.channel.update({
      where: { id: t.channelId },
      data: { archivedAt: new Date() },
    });
    expect((await send(t.bob)).status).toBe(403);

    expect(await stand.prisma.outbox.count({ where: { type: 'thread.reply.created' } })).toBe(1);
  });

  it('brings the replies of a lost window with the next digest of the thread', async () => {
    const t = await team();
    await reply(t, t.ann);
    await queue.obliterate({ force: true });
    await reply(t, t.ann);
    await endWindow(t);

    expect(await digests(t.root)).toEqual([2]);
  });

  it('counts a reply older than an hour before the window in no digest', async () => {
    const t = await team();
    const old = await reply(t, t.ann);
    await queue.obliterate({ force: true });
    await stand.prisma.message.update({
      where: { id: old.id },
      data: { createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
    });
    await reply(t, t.ann);
    await endWindow(t);

    expect(await digests(t.root)).toEqual([1]);
  });

  it('loses no reply when the event of a later one is handled first', async () => {
    const t = await team();
    const send = async () => {
      const sent = await postReply(stand.apps[0]!, t.channelId, t.rootId, 'x', undefined, t.ann);
      expect(sent.status).toBe(201);
    };
    await send();
    await send();
    const events = await stand.prisma.outbox.findMany({
      where: { type: 'thread.reply.created' },
      orderBy: { id: 'desc' },
    });
    expect(events).toHaveLength(2);
    const { digest } = processors();
    for (const { id, payload } of events) {
      await digest.process({ id, name: 'reply', data: payload } as unknown as Job);
    }
    await endWindow(t);

    expect(await digests(t.root)).toEqual([2]);
  });

  it('loses no reply when a repeated event opens a second window with the same reply', async () => {
    const t = await team();
    const first = await reply(t, t.ann);
    await endWindow(t);
    const data = { rootMessageId: t.rootId, replyId: first.id };
    await processors().digest.process({ id: 'again', name: 'reply', data } as unknown as Job);
    await reply(t, t.ann);
    await endWindow(t);

    expect(await digests(t.root)).toEqual([1, 1]);
  });
});
