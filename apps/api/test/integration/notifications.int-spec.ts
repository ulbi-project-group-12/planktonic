// The notification center (UL-341) against a real Postgres. Run with `pnpm test:integration`.
//
// The key properties: `notify()` twice with one dedupe key — one after the other or at the same
// moment — leaves one row (the unique index, not a check in code); the actor of an action gets no
// notification about it; a mention in a sent message writes a `mention.created` outbox row in the
// send's transaction, and its handler makes the mentioned user's notification, which
// `GET /notifications` then lists for them and for nobody else.
import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { describe, expect, it } from 'vitest';
import { ListNotificationsResponse, MessageResponse, mentionToken } from '@app/contracts';
import {
  type MentionCreatedPayload,
  MentionCreatedPayloadSchema,
} from '../../src/core/outbox/outbox-events.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import {
  MentionNotificationProcessor,
  type MentionNotificationResult,
} from '../../src/modules/notifications/mention-notification.processor.js';
import { NotificationLevelRepository } from '../../src/modules/notifications/notification-level.repository.js';
import { NotificationService } from '../../src/modules/notifications/notification.service.js';
import { NotificationsRepository } from '../../src/modules/notifications/notifications.repository.js';
import { authorization, deleteMessage, postMessage } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

function writer() {
  const repository = new NotificationsRepository(stand.prisma as unknown as PrismaService);
  const service = new NotificationService(
    repository,
    new NotificationLevelRepository(stand.prisma as unknown as PrismaService),
  );
  return { service, processor: new MentionNotificationProcessor(service, repository) };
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
    expect(after.items[0]?.message).toBeNull();
  });
});
