// Channel and project notification levels (UL-348, UL-349) against a real Postgres. Run with `pnpm test:integration`.
//
// The key properties: a user reads and writes only their own level and only for a channel they can
// read; "nothing" keeps a mention from becoming a notification, "mentions only" and no setting do
// not; the mention itself is stored either way. A channel without a level follows its project.
import { randomUUID } from 'node:crypto';
import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { MessageResponse, NotificationLevelResponseSchema, mentionToken } from '@app/contracts';
import { AccessService } from '../../src/core/access/access.service.js';
import {
  type MentionCreatedPayload,
  MentionCreatedPayloadSchema,
} from '../../src/core/outbox/outbox-events.js';
import { OutboxRepository } from '../../src/core/outbox/outbox.repository.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import {
  MentionNotificationProcessor,
  type MentionNotificationResult,
} from '../../src/modules/notifications/mention-notification.processor.js';
import type { NotificationEventsService } from '../../src/modules/notifications/notification-events.service.js';
import { NotificationLevelRepository } from '../../src/modules/notifications/notification-level.repository.js';
import { NotificationService } from '../../src/modules/notifications/notification.service.js';
import { NotificationsRepository } from '../../src/modules/notifications/notifications.repository.js';
import { authorization, postMessage } from './support/http.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

function processor() {
  const prisma = stand.prisma as unknown as PrismaService;
  const repository = new NotificationsRepository(prisma);
  const service = new NotificationService(
    repository,
    new NotificationLevelRepository(prisma),
    new OutboxService(new OutboxRepository(prisma)),
  );
  // Events are covered in notifications.int-spec; here the announce is a no-op.
  const events = { publishNew: () => Promise.resolve() };
  return new MentionNotificationProcessor(
    service,
    repository,
    events as unknown as NotificationEventsService,
  );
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

/** A PUBLIC channel the seeded author, `ann` and `bob` read, in a fresh workspace. */
async function team() {
  const unique = randomUUID().slice(0, 8);
  const ann = await user('ann');
  const bob = await user('bob');
  const people = [DEFAULT_AUTHOR_ID, ann, bob];
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: `ul348-${unique}`,
      slug: `ul348-${unique}`,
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
  const projectId = workspace.projects[0]!.id;
  const channel = await stand.prisma.channel.create({
    data: {
      type: 'PUBLIC',
      name: 'general',
      createdById: DEFAULT_AUTHOR_ID,
      workspaceId: workspace.id,
      projectId,
    },
    select: { id: true },
  });
  return { channelId: channel.id, projectId, slug: workspace.slug, ann, bob };
}

const RESET = Symbol('DELETE');

/** GET without a body, DELETE with `RESET`, else PUT; `scope` is the address of what has the level. */
async function callScope(userId: string, scope: string, body?: unknown): Promise<Response> {
  const app = stand.apps[0]!;
  if (body === RESET) {
    return fetch(`${await app.getUrl()}/api/${scope}/notification-level`, {
      method: 'DELETE',
      headers: { authorization: await authorization(app, userId) },
    });
  }
  return fetch(`${await app.getUrl()}/api/${scope}/notification-level`, {
    method: body === undefined ? 'GET' : 'PUT',
    headers: {
      authorization: await authorization(app, userId),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const call = (userId: string, channelId: string, body?: unknown) =>
  callScope(userId, `channels/${channelId}`, body);

const callProject = (userId: string, slug: string, body?: unknown, key = 'WEB') =>
  callScope(userId, `workspaces/${slug}/projects/${key}`, body);

/** The answer of a GET that must succeed. */
async function read(response: Response) {
  expect(response.status).toBe(200);
  return NotificationLevelResponseSchema.parse(await response.json());
}

async function level(userId: string, channelId: string) {
  const response = await call(userId, channelId);
  expect(response.status).toBe(200);
  return NotificationLevelResponseSchema.parse(await response.json()).level;
}

/** Sends a message and runs its `mention.created` event once, as the worker would. */
async function sendAndNotify(channelId: string, text: string) {
  const sent = await postMessage(stand.apps[0]!, channelId, text);
  expect(sent.status).toBe(201);
  const { id } = MessageResponse.parse(await sent.json());
  const rows = await stand.prisma.outbox.findMany({ where: { type: 'mention.created' } });
  const jobs = rows
    .map((row) => ({ id: row.id, data: MentionCreatedPayloadSchema.parse(row.payload) }))
    .filter((job) => job.data.messageId === id);
  expect(jobs).toHaveLength(1);
  await processor().process(
    jobs[0] as unknown as Job<MentionCreatedPayload, MentionNotificationResult>,
  );
}

const notified = async (userId: string) =>
  stand.prisma.notification.count({ where: { userId, type: 'mention' } });

describe('channel notification level (UL-348)', () => {
  it('stores the level of the caller only; a user id in the body changes nobody else', async () => {
    const { channelId, ann, bob } = await team();
    await expect(level(ann, channelId)).resolves.toBe('ALL');

    const saved = await call(ann, channelId, { level: 'NONE', userId: bob });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ level: 'NONE', source: 'CHANNEL' });

    await expect(level(ann, channelId)).resolves.toBe('NONE');
    await expect(level(bob, channelId)).resolves.toBe('ALL');
    expect(await stand.prisma.notificationPref.findMany({ select: { userId: true } })).toEqual([
      { userId: ann },
    ]);
  });

  it('keeps one row through repeated and parallel writes', async () => {
    const { channelId, ann } = await team();

    const answers = await Promise.all(
      ['NONE', 'NONE', 'MENTIONS', 'MENTIONS'].map((value) =>
        call(ann, channelId, { level: value }),
      ),
    );

    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
    expect(await stand.prisma.notificationPref.count({ where: { userId: ann } })).toBe(1);
  });

  it('refuses an unknown level', async () => {
    const { channelId, ann } = await team();
    expect((await call(ann, channelId, { level: 'MUTE' })).status).toBe(400);
    expect(await stand.prisma.notificationPref.count()).toBe(0);
  });

  it('answers 404 to someone who cannot read the channel; the level survives the gap', async () => {
    const { channelId, projectId, ann } = await team();
    const outsider = await user('outsider');
    for (const response of [
      await call(outsider, channelId),
      await call(outsider, channelId, { level: 'NONE' }),
      await call(ann, randomUUID()),
    ]) {
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'channel.not_found' });
    }

    expect((await call(ann, channelId, { level: 'NONE' })).status).toBe(200);
    await stand.prisma.projectMember.deleteMany({ where: { userId: ann } });
    expect((await call(ann, channelId)).status).toBe(404);
    expect((await call(ann, channelId, { level: 'ALL' })).status).toBe(404);

    await stand.prisma.projectMember.create({
      data: { projectId, userId: ann, role: 'MEMBER' },
    });
    await expect(level(ann, channelId)).resolves.toBe('NONE');
  });

  it('writes nothing when the membership goes away between the check and the write', async () => {
    const { channelId, ann } = await team();
    const access = stand.apps[0]!.get(AccessService);
    const check = access.assertCanRead.bind(access);
    const spy = vi.spyOn(access, 'assertCanRead').mockImplementationOnce(async (user, id) => {
      const channel = await check(user, id);
      await stand.prisma.projectMember.deleteMany({ where: { userId: ann } });
      return channel;
    });

    const response = await call(ann, channelId, { level: 'NONE' });
    spy.mockRestore();

    expect(response.status).toBe(404);
    expect(await stand.prisma.notificationPref.count()).toBe(0);
  });

  it('lets a standup reminder arrive at "nothing": it is not a channel message', async () => {
    const { channelId, ann } = await team();
    expect((await call(ann, channelId, { level: 'NONE' })).status).toBe(200);
    const prisma = stand.prisma as unknown as PrismaService;
    const service = new NotificationService(
      new NotificationsRepository(prisma),
      new NotificationLevelRepository(prisma),
      new OutboxService(new OutboxRepository(prisma)),
    );
    const { workspaceId } = await stand.prisma.channel.findUniqueOrThrow({
      where: { id: channelId },
      select: { workspaceId: true },
    });
    const runId = randomUUID();

    await expect(
      service.notify({
        userId: ann,
        actorId: null,
        workspaceId,
        type: 'standup_reminder',
        entityType: 'STANDUP_RUN',
        entityId: runId,
        payload: { runId },
        dedupeKey: `standup:${runId}`,
        channelId,
      }),
    ).resolves.toBe('created');
  });

  it('makes no notification at "nothing", and one at "mentions only" or without a setting', async () => {
    const { channelId, ann, bob } = await team();
    expect((await call(ann, channelId, { level: 'NONE' })).status).toBe(200);

    await sendAndNotify(channelId, `${mentionToken(ann)} ${mentionToken(bob)} hi`);

    expect(await notified(ann)).toBe(0);
    expect(await notified(bob)).toBe(1);
    // The mention itself is stored: badges and unread counters do not follow the level.
    expect(await stand.prisma.mention.count({ where: { userId: ann } })).toBe(1);

    expect((await call(ann, channelId, { level: 'MENTIONS' })).status).toBe(200);
    await sendAndNotify(channelId, `${mentionToken(ann)} again`);

    // Only the new message: the muted one does not come back after the change.
    expect(await notified(ann)).toBe(1);
  });
});

describe('project notification level (UL-349)', () => {
  it('applies to a channel without its own level; the channel’s own level wins', async () => {
    const { channelId, slug, ann, bob } = await team();
    await expect(callProject(ann, slug).then(read)).resolves.toEqual({
      level: 'ALL',
      source: 'DEFAULT',
    });

    // Only the project is set.
    const saved = await callProject(ann, slug, { level: 'NONE', userId: bob });
    await expect(read(saved)).resolves.toEqual({ level: 'NONE', source: 'PROJECT' });
    await expect(callProject(ann, slug).then(read)).resolves.toEqual({
      level: 'NONE',
      source: 'PROJECT',
    });
    await expect(call(ann, channelId).then(read)).resolves.toEqual({
      level: 'NONE',
      source: 'PROJECT',
    });
    await sendAndNotify(channelId, `${mentionToken(ann)} ${mentionToken(bob)} hi`);
    expect(await notified(ann)).toBe(0);
    // Nothing is set for Bob.
    expect(await notified(bob)).toBe(1);

    // Both are set, and the channel is the louder one.
    expect((await call(ann, channelId, { level: 'ALL' })).status).toBe(200);
    await expect(call(ann, channelId).then(read)).resolves.toEqual({
      level: 'ALL',
      source: 'CHANNEL',
    });
    await sendAndNotify(channelId, `${mentionToken(ann)} again`);
    expect(await notified(ann)).toBe(1);

    // Back to the project, twice: the second reset finds nothing to remove.
    for (let time = 0; time < 2; time += 1) {
      expect((await call(ann, channelId, RESET)).status).toBe(204);
    }
    await expect(call(ann, channelId).then(read)).resolves.toEqual({
      level: 'NONE',
      source: 'PROJECT',
    });
    await sendAndNotify(channelId, `${mentionToken(ann)} once more`);
    expect(await notified(ann)).toBe(1);

    for (let time = 0; time < 2; time += 1) {
      expect((await callProject(ann, slug, RESET)).status).toBe(204);
    }
    await expect(call(ann, channelId).then(read)).resolves.toEqual({
      level: 'ALL',
      source: 'DEFAULT',
    });
    expect(await stand.prisma.notificationPref.count()).toBe(0);
  });

  it('does not reach the channels of another project, nor a direct message', async () => {
    const { channelId, projectId, slug, ann, bob } = await team();
    const { workspaceId } = await stand.prisma.project.findUniqueOrThrow({
      where: { id: projectId },
      select: { workspaceId: true },
    });
    await stand.prisma.project.create({
      data: {
        key: 'OPS',
        name: 'Operations',
        workspaceId,
        members: { create: { userId: ann, role: 'MEMBER' } },
      },
    });
    const dm = await stand.prisma.channel.create({
      data: {
        type: 'DM',
        createdById: ann,
        workspaceId,
        dmKey: [workspaceId, ...[ann, bob].sort()].join(':'),
        members: { create: [ann, bob].map((userId) => ({ userId, role: 'MEMBER' as const })) },
      },
      select: { id: true },
    });

    expect((await callProject(ann, slug, { level: 'NONE' }, 'OPS')).status).toBe(200);
    await expect(level(ann, channelId)).resolves.toBe('ALL');
    expect((await callProject(ann, slug, { level: 'NONE' })).status).toBe(200);
    await expect(level(ann, channelId)).resolves.toBe('NONE');
    await expect(call(ann, dm.id).then(read)).resolves.toEqual({ level: 'ALL', source: 'DEFAULT' });
  });

  it('keeps one row through parallel writes', async () => {
    const { slug, ann } = await team();
    const answers = await Promise.all(
      ['NONE', 'NONE', 'MENTIONS', 'MENTIONS'].map((value) =>
        callProject(ann, slug, { level: value }),
      ),
    );
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200, 200]);
    expect(await stand.prisma.notificationPref.count({ where: { userId: ann } })).toBe(1);
  });

  it('answers 404 to someone who cannot see the project or the channel, on every method', async () => {
    const { channelId, projectId, slug, ann } = await team();
    const outsider = await user('outsider');
    const bodies = [undefined, { level: 'NONE' }, RESET];
    for (const body of bodies) {
      for (const response of [
        await callProject(outsider, slug, body),
        await callProject(ann, slug, body, 'GONE'),
      ]) {
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ code: 'project.not_found' });
      }
      expect((await call(outsider, channelId, body)).status).toBe(404);
    }

    // Removed from the project: no access to the level, which is kept for a return.
    expect((await callProject(ann, slug, { level: 'NONE' })).status).toBe(200);
    await stand.prisma.projectMember.deleteMany({ where: { userId: ann } });
    for (const body of bodies) {
      expect((await callProject(ann, slug, body)).status).toBe(404);
      expect((await call(ann, channelId, body)).status).toBe(404);
    }
    await stand.prisma.projectMember.create({ data: { projectId, userId: ann, role: 'MEMBER' } });
    await expect(level(ann, channelId)).resolves.toBe('NONE');
  });

  it.each([
    ['a new level', { level: 'NONE' }, 0],
    ['a reset', RESET, 1],
  ])('refuses %s that waited for a removal from the project', async (_case, body, rows) => {
    const { projectId, slug, ann } = await team();
    if (rows > 0) expect((await callProject(ann, slug, { level: 'ALL' })).status).toBe(200);

    let write: Promise<Response> | undefined;
    await stand.prisma.$transaction(
      async (tx) => {
        // The removal is not committed yet: the first check of the request still sees the member.
        const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        await tx.projectMember.delete({
          where: { projectId_userId: { projectId, userId: ann } },
        });
        write = callProject(ann, slug, body);
        await waitFor(async () => {
          const [blocked] = await stand.prisma.$queryRaw<{ waiting: boolean }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE ${holder!.pid}::int = ANY(pg_blocking_pids(pid))
            ) AS waiting
          `;
          expect(blocked?.waiting).toBe(true);
        });
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );

    const response = await write!;
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'project.not_found' });
    // Nothing is written, and nothing is removed.
    expect(await stand.prisma.notificationPref.count({ where: { userId: ann } })).toBe(rows);
  });

  it.each(['OWNER', 'ADMIN'] as const)(
    'lets a workspace %s who is not in the project set and remove a level',
    async (role) => {
      const { projectId, slug, ann } = await team();
      await stand.prisma.workspaceMember.updateMany({ where: { userId: ann }, data: { role } });
      await stand.prisma.projectMember.deleteMany({ where: { projectId, userId: ann } });

      const saved = await callProject(ann, slug, { level: 'MENTIONS' });
      await expect(read(saved)).resolves.toEqual({ level: 'MENTIONS', source: 'PROJECT' });
      expect((await callProject(ann, slug, RESET)).status).toBe(204);
      expect(await stand.prisma.notificationPref.count()).toBe(0);
    },
  );
});
