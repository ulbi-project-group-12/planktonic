// The notification center (UL-341) against a real Postgres. Run with `pnpm test:integration`.
//
// The key properties: `notify()` twice with one dedupe key — one after the other or at the same
// moment — leaves one row (the unique index, not a check in code); the actor of an action gets no
// notification about it; a mention in a sent message writes a `mention.created` outbox row in the
// send's transaction, and its handler makes the mentioned user's notification, which
// `GET /notifications` then lists for them and for nobody else. UL-342 adds the live side:
// a created row is announced as `notification:new` to the recipient's room only, once, after
// the commit, with exactly the item the REST list would return.
import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ListNotificationsResponse,
  MessageResponse,
  NOTIFICATION_NEW_EVENT,
  NotificationNewEvent,
  NotificationUnreadCountResponse,
  mentionToken,
} from '@app/contracts';
import { AccessRepository } from '../../src/core/access/access.repository.js';
import { AccessService } from '../../src/core/access/access.service.js';
import { validateEnv, type Env } from '../../src/core/config/env.js';
import {
  type MentionCreatedPayload,
  MentionCreatedPayloadSchema,
} from '../../src/core/outbox/outbox-events.js';
import { OutboxRepository } from '../../src/core/outbox/outbox.repository.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import {
  defaultRelayClientFactory,
  RedisRelayPublisher,
} from '../../src/core/realtime/redis-relay.publisher.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import {
  MentionNotificationProcessor,
  type MentionNotificationResult,
} from '../../src/modules/notifications/mention-notification.processor.js';
import { NotificationCenterService } from '../../src/modules/notifications/notification-center.service.js';
import { NotificationEventsService } from '../../src/modules/notifications/notification-events.service.js';
import { NotificationLevelRepository } from '../../src/modules/notifications/notification-level.repository.js';
import { NotificationService } from '../../src/modules/notifications/notification.service.js';
import { NotificationsRepository } from '../../src/modules/notifications/notifications.repository.js';
import { EVENT_TIMEOUT_MS, recordEvents } from './support/events.js';
import { authorization, deleteMessage, postMessage } from './support/http.js';
import { useStand } from './support/stand.js';
import { WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'] });

const config = new ConfigService<Env, true>(validateEnv(process.env));
let publisher: RedisRelayPublisher;

/** What is left of a row whose message the reader can no longer read (UL-884). */
const HIDDEN_MESSAGE = { entityId: '', groupKey: null, actor: null, message: null };

beforeEach(async () => {
  publisher = new RedisRelayPublisher(config, 'test-worker-1', defaultRelayClientFactory);
  // It connects in the background and drops what is published before that.
  await expect.poll(() => publisher.ready, WAIT).toBe(true);
});

afterEach(async () => {
  await publisher.onApplicationShutdown();
});

function writer() {
  const prisma = stand.prisma as unknown as PrismaService;
  const repository = new NotificationsRepository(prisma);
  const service = new NotificationService(
    repository,
    new NotificationLevelRepository(prisma),
    new OutboxService(new OutboxRepository(prisma)),
  );
  const center = new NotificationCenterService(
    repository,
    stand.apps[0]!.get(AccessService),
    publisher,
  );
  const events = new NotificationEventsService(center, repository, publisher);
  const processor = new MentionNotificationProcessor(service, repository, events);
  return { service, events, processor };
}

async function user(name: string): Promise<string> {
  const created = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name,
      email: `${name}-${randomUUID().slice(0, 8)}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  return created.id;
}

/** A PUBLIC channel the seeded author, `member` and `other` read, in a fresh workspace. */
async function team() {
  const unique = randomUUID().slice(0, 8);
  const member = await user('member');
  const other = await user('other');
  const people = [DEFAULT_AUTHOR_ID, member, other];
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `ul341-${unique}`,
      slug: `ul341-${unique}`,
      members: { create: people.map((userId) => ({ userId, role: 'MEMBER' as const })) },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members: { create: people.map((userId) => ({ userId, role: 'MEMBER' as const })) },
        },
      },
    },
    include: { projects: { select: { id: true } } },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      type: 'PUBLIC',
      name: 'general',
      createdById: DEFAULT_AUTHOR_ID,
      workspaceId: workspace.id,
      projectId: workspace.projects[0]!.id,
    },
    select: { id: true },
  });
  return { channelId: channel.id, workspaceId: workspace.id, slug: workspace.slug, member, other };
}

function notifyInput(userId: string, workspaceId: string, actorId: string | null = null) {
  const messageId = '0193b3a0-7c1e-7000-8000-000000000001';
  return {
    userId,
    actorId,
    workspaceId,
    type: 'mention' as const,
    entityType: 'MESSAGE' as const,
    entityId: messageId,
    payload: { messageId },
    dedupeKey: `mention:${messageId}`,
  };
}

async function list(userId: string, query = '') {
  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api/notifications${query}`, {
    headers: { authorization: await authorization(app, userId) },
  });
  expect(response.status).toBe(200);
  return ListNotificationsResponse.parse(await response.json());
}

async function unreadCount(userId: string) {
  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api/notifications/unread-count`, {
    headers: { authorization: await authorization(app, userId) },
  });
  expect(response.status).toBe(200);
  return NotificationUnreadCountResponse.parse(await response.json());
}

/** The `mention.created` events the sends wrote, oldest first, as their jobs would carry them. */
async function mentionJobs() {
  const rows = await stand.prisma.outbox.findMany({
    where: { type: 'mention.created' },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map(
    (row) =>
      ({
        id: row.id,
        data: MentionCreatedPayloadSchema.parse(row.payload),
      }) as unknown as Job<MentionCreatedPayload, MentionNotificationResult>,
  );
}

describe('notification center (UL-341)', () => {
  it('writes one row for two notify() calls with the same dedupe key', async () => {
    const { workspaceId, member } = await team();
    const { service } = writer();

    const first = await service.notify(notifyInput(member, workspaceId, DEFAULT_AUTHOR_ID));
    const second = await service.notify(notifyInput(member, workspaceId, DEFAULT_AUTHOR_ID));

    expect([first, second]).toEqual(['created', 'duplicate']);
    expect(await stand.prisma.notification.count({ where: { userId: member } })).toBe(1);
  });

  it('keeps one row when the same notification races in parallel (two workers)', async () => {
    const { workspaceId, member } = await team();
    const { service } = writer();

    const outcomes = await Promise.all(
      Array.from({ length: 8 }, () => service.notify(notifyInput(member, workspaceId))),
    );

    expect(outcomes.filter((outcome) => outcome === 'created')).toHaveLength(1);
    expect(await stand.prisma.notification.count({ where: { userId: member } })).toBe(1);
  });

  it('does not notify the actor about their own action', async () => {
    const { workspaceId } = await team();
    const { service } = writer();

    const outcome = await service.notify(
      notifyInput(DEFAULT_AUTHOR_ID, workspaceId, DEFAULT_AUTHOR_ID),
    );

    expect(outcome).toBe('own_action');
    expect(await stand.prisma.notification.count()).toBe(0);
  });

  it('turns a mention into a notification the mentioned user lists, and nobody else', async () => {
    const { channelId, workspaceId, slug, member, other } = await team();
    const { processor } = writer();
    const app = stand.apps[0]!;

    const sent = await postMessage(app, channelId, `${mentionToken(member)} please review`);
    expect(sent.status).toBe(201);
    const message = MessageResponse.parse(await sent.json());
    const [job] = await mentionJobs();
    expect(job?.data).toEqual({
      messageId: message.id,
      channelId,
      workspaceId,
      parentId: null,
      authorId: DEFAULT_AUTHOR_ID,
      recipients: [{ userId: member, kind: 'USER' }],
    });

    // A redelivered job (at least once) writes nothing more.
    await expect(processor.process(job!)).resolves.toEqual({ created: 1 });
    await expect(processor.process(job!)).resolves.toEqual({ created: 0 });

    const mine = await list(member);
    expect(mine.items).toHaveLength(1);
    expect(mine.items[0]).toMatchObject({
      type: 'mention',
      entityType: 'MESSAGE',
      entityId: message.id,
      readAt: null,
      actor: { id: DEFAULT_AUTHOR_ID, name: 'test-user' },
      message: {
        id: message.id,
        channelId,
        deleted: false,
        channel: { type: 'PUBLIC', name: 'general', workspaceSlug: slug },
      },
    });
    expect(mine.items[0]?.payload).not.toHaveProperty('body');
    // Another user's notifications are never listed; the author got none.
    expect((await list(other)).items).toEqual([]);
    expect((await list(DEFAULT_AUTHOR_ID)).items).toEqual([]);
  });

  it('writes nothing for a mention whose message was deleted before the job ran', async () => {
    const { channelId, member } = await team();
    const { processor } = writer();
    const app = stand.apps[0]!;
    const sent = await postMessage(app, channelId, `${mentionToken(member)} oops`);
    const message = MessageResponse.parse(await sent.json());
    expect((await deleteMessage(app, channelId, message.id)).status).toBe(200);

    const [job] = await mentionJobs();
    await expect(processor.process(job!)).resolves.toEqual({ created: 0 });
    expect(await stand.prisma.notification.count()).toBe(0);
  });

  it('pages newest first and hides the channel of a message the user can no longer read', async () => {
    const { channelId, workspaceId, member } = await team();
    const { service } = writer();
    const app = stand.apps[0]!;
    const sent = await postMessage(app, channelId, `${mentionToken(member)} hi`);
    const message = MessageResponse.parse(await sent.json());
    const [job] = await mentionJobs();
    await writer().processor.process(job!);
    for (const n of [1, 2]) {
      await service.notify({ ...notifyInput(member, workspaceId), dedupeKey: `test:${String(n)}` });
    }

    const first = await list(member, '?limit=2');
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBe(first.items[1]?.id);
    const second = await list(member, `?limit=2&cursor=${first.nextCursor!}`);
    expect(second.items.map((item) => item.entityId)).toEqual([message.id]);
    expect(second.nextCursor).toBeNull();

    // Out of the project, out of the channel: the row stays, its message says nothing.
    await stand.prisma.projectMember.deleteMany({ where: { userId: member } });
    const after = await list(member, `?limit=2&cursor=${first.nextCursor!}`);
    expect(after.items[0]).toMatchObject(HIDDEN_MESSAGE);
    for (const id of [message.id, channelId, DEFAULT_AUTHOR_ID]) {
      expect(JSON.stringify(after)).not.toContain(id);
    }
  });
});

describe('unread count (UL-342)', () => {
  it('counts a created notification once, a duplicate does not add to it', async () => {
    const { workspaceId, member } = await team();
    const { service } = writer();

    expect((await unreadCount(member)).unreadCount).toBe(0);

    const first = await service.notify(notifyInput(member, workspaceId, DEFAULT_AUTHOR_ID));
    expect(first).toBe('created');

    expect((await unreadCount(member)).unreadCount).toBe(1);

    const second = await service.notify(notifyInput(member, workspaceId, DEFAULT_AUTHOR_ID));
    expect(second).toBe('duplicate');

    expect((await unreadCount(member)).unreadCount).toBe(1);
  });

  it("counts only the caller's own notifications", async () => {
    const { workspaceId, member, other } = await team();
    const { service } = writer();

    await service.notify(notifyInput(member, workspaceId, DEFAULT_AUTHOR_ID));

    expect((await unreadCount(member)).unreadCount).toBe(1);
    expect((await unreadCount(other)).unreadCount).toBe(0);
  });

  it('does not count notifications with a readAt', async () => {
    const { workspaceId, member } = await team();
    const { service } = writer();

    await service.notify(notifyInput(member, workspaceId, DEFAULT_AUTHOR_ID));
    expect((await unreadCount(member)).unreadCount).toBe(1);

    await stand.prisma.notification.updateMany({
      where: { userId: member },
      data: { readAt: new Date() },
    });

    expect((await unreadCount(member)).unreadCount).toBe(0);
  });

  it('answers 401 without a token', async () => {
    const app = stand.apps[0]!;

    const response = await fetch(`${await app.getUrl()}/api/notifications/unread-count`);
    expect(response.status).toBe(401);
  });
});

describe('notification:new events (UL-342)', () => {
  it('delivers the full item to the recipient and to nobody else', async () => {
    const { channelId, member, other } = await team();
    const app = stand.apps[0]!;
    const memberSocket = await stand.connect(app, 'member', { as: member });
    const otherSocket = await stand.connect(app, 'other', { as: other });
    const mine = recordEvents(memberSocket, NOTIFICATION_NEW_EVENT, NotificationNewEvent.parse);
    const others = recordEvents(otherSocket, NOTIFICATION_NEW_EVENT, NotificationNewEvent.parse);

    const sent = await postMessage(app, channelId, `${mentionToken(member)} please review`);
    expect(sent.status).toBe(201);
    const message = MessageResponse.parse(await sent.json());
    const [job] = await mentionJobs();
    await writer().processor.process(job!);

    await mine.waitForCount(1);
    // The socket shows exactly what GET /notifications returns: one item-building logic (UL-342).
    const [item] = (await list(member)).items;
    expect(mine.events[0]?.notification).toEqual(item);
    expect(mine.events[0]?.notification.message).toMatchObject({ id: message.id, channelId });

    // The event goes to the recipient's room only: another user of the same channel gets nothing.
    await expect(others.waitForCount(1, EVENT_TIMEOUT_MS)).rejects.toThrow();
    expect(others.events).toHaveLength(0);
  }, 20_000);

  it('announces nothing twice when the job is redelivered', async () => {
    const { channelId, member } = await team();
    const app = stand.apps[0]!;
    const memberSocket = await stand.connect(app, 'member', { as: member });
    const mine = recordEvents(memberSocket, NOTIFICATION_NEW_EVENT, NotificationNewEvent.parse);

    await postMessage(app, channelId, `${mentionToken(member)} hi`);
    const [job] = await mentionJobs();
    const { processor } = writer();
    await processor.process(job!);
    await mine.waitForCount(1);

    // At least once delivery: the repeat writes nothing (duplicate), so it announces nothing.
    await processor.process(job!);
    await expect(mine.waitForCount(2, EVENT_TIMEOUT_MS)).rejects.toThrow();
    expect(mine.events).toHaveLength(1);
  }, 20_000);

  it('announces exactly once when two workers race on the same job', async () => {
    const { channelId, member } = await team();
    const app = stand.apps[0]!;
    const memberSocket = await stand.connect(app, 'member', { as: member });
    const mine = recordEvents(memberSocket, NOTIFICATION_NEW_EVENT, NotificationNewEvent.parse);

    await postMessage(app, channelId, `${mentionToken(member)} race`);
    const [job] = await mentionJobs();
    // Two workers pick the redelivered job at the same moment: the unique index chooses one
    // creator, and only the creator announces.
    await Promise.all([writer().processor.process(job!), writer().processor.process(job!)]);

    await mine.waitForCount(1);
    await expect(mine.waitForCount(2, EVENT_TIMEOUT_MS)).rejects.toThrow();
    expect(mine.events).toHaveLength(1);
    expect(await stand.prisma.notification.count({ where: { userId: member } })).toBe(1);
  }, 20_000);

  it('hides the message of a channel the recipient can no longer read', async () => {
    const { channelId, member } = await team();
    const app = stand.apps[0]!;
    const memberSocket = await stand.connect(app, 'member', { as: member });
    const mine = recordEvents(memberSocket, NOTIFICATION_NEW_EVENT, NotificationNewEvent.parse);

    await postMessage(app, channelId, `${mentionToken(member)} before you left`);
    const [job] = await mentionJobs();
    // Out of the project before the job runs: the row is still theirs, the channel is not.
    await stand.prisma.projectMember.deleteMany({ where: { userId: member } });
    await writer().processor.process(job!);

    await mine.waitForCount(1);
    expect(mine.events[0]?.notification).toMatchObject(HIDDEN_MESSAGE);
    expect((await list(member)).items[0]).toMatchObject(HIDDEN_MESSAGE);
    for (const id of [channelId, DEFAULT_AUTHOR_ID]) {
      expect(JSON.stringify(mine.events)).not.toContain(id);
    }
  });
});

describe('standup reminder of a project the reader cannot see (UL-1068)', () => {
  /** A reminder of `member` about a standup day of the team's project. */
  async function remind() {
    const { channelId, workspaceId, slug, member } = await team();
    const { id: projectId } = await stand.prisma.project.findFirstOrThrow({
      where: { workspaceId },
      select: { id: true },
    });
    const config = await stand.prisma.standupConfig.create({
      data: {
        projectId,
        channelId,
        questions: [{ id: randomUUID(), text: 'What did you do?' }],
        localTime: '09:00',
        days: [1],
        tz: 'UTC',
        updatedById: DEFAULT_AUTHOR_ID,
      },
    });
    const run = await stand.prisma.standupRun.create({
      data: { configId: config.id, localDate: '2099-12-10', questions: [] },
    });
    const payload = {
      configId: config.id,
      runId: run.id,
      projectId,
      localDate: run.localDate,
      workspaceSlug: slug,
      projectKey: 'WEB',
    };
    const dedupeKey = `remind:${config.id}:${run.localDate}:${member}`;
    const { service, events } = writer();
    await service.notify({
      userId: member,
      actorId: null,
      workspaceId,
      type: 'standup_reminder',
      entityType: 'STANDUP_RUN',
      entityId: run.id,
      payload,
      dedupeKey,
    });
    const secrets = [slug, projectId, config.id, run.id, channelId, run.localDate, '"WEB"'];
    const membership = { userId: member, workspaceId, projectId };
    return { ...membership, channelId, payload, runId: run.id, dedupeKey, events, secrets };
  }

  const HIDDEN = { entityId: '', payload: {}, groupKey: null, actor: null };

  it('keeps the row but names nothing until the access is back, read and live', async () => {
    const { userId, projectId, payload, runId, dedupeKey, events, secrets } = await remind();
    const full = { entityId: runId, payload };
    const [before] = (await list(userId)).items;
    expect(before).toMatchObject(full);

    await stand.prisma.projectMember.deleteMany({ where: { userId, projectId } });
    const socket = await stand.connect(stand.apps[0]!, 'member', { as: userId });
    const mine = recordEvents(socket, NOTIFICATION_NEW_EVENT, NotificationNewEvent.parse);
    await events.publishNew([{ userId, dedupeKey }]);
    await mine.waitForCount(1);
    const after = await list(userId);
    expect(after.items).toEqual([{ ...before, ...HIDDEN }]);
    expect(mine.events[0]?.notification).toEqual(after.items[0]);
    for (const secret of secrets) {
      expect(JSON.stringify([after, mine.events])).not.toContain(secret);
    }

    await stand.prisma.projectMember.create({ data: { userId, projectId, role: 'MEMBER' } });
    expect((await list(userId)).items).toEqual([before]);
  });

  it('follows the standup page: a workspace admin outside the project still reads it', async () => {
    const { userId, workspaceId, projectId, channelId, payload } = await remind();
    await stand.prisma.projectMember.deleteMany({ where: { userId, projectId } });
    await stand.prisma.workspaceMember.update({
      where: { workspaceId_userId: { workspaceId, userId } },
      data: { role: 'ADMIN' },
    });
    // The channel of the standup is archived: the history of its days stays readable.
    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date() },
    });
    expect((await list(userId)).items[0]).toMatchObject({ payload });

    // Out of the workspace, the role in it says nothing any more.
    await stand.prisma.workspaceMember.delete({
      where: { workspaceId_userId: { workspaceId, userId } },
    });
    expect((await list(userId)).items[0]).toMatchObject(HIDDEN);
  });

  it('counts no role of a deactivated account', async () => {
    const { userId, projectId } = await remind();
    const repository = stand.apps[0]!.get(AccessRepository);
    const roles = () => repository.listProjectRoles(userId, [projectId]);
    await expect(roles()).resolves.toEqual([
      { projectId, workspaceRole: 'MEMBER', projectRole: 'MEMBER' },
    ]);

    await stand.prisma.user.update({ where: { id: userId }, data: { deactivatedAt: new Date() } });
    await expect(roles()).resolves.toEqual([{ projectId, workspaceRole: null, projectRole: null }]);
  });
});
