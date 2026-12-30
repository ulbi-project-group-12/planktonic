// The hourly clean-up of old service rows against real Postgres (UL-910): what goes, what stays, and
// the plans of the unread count and of the clean-up itself. The results of a commit's checks, which go
// together, are in github-early-checks.int-spec.ts.
import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import { beforeEach, describe, expect, it } from 'vitest';
import { MetricsService } from '../../src/core/metrics/metrics.service.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { firstUuidV7At } from '../../src/core/prisma/uuid-v7.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { AdminOverviewRepository } from '../../src/modules/admin/admin-overview.repository.js';
import { ImpersonationRepository } from '../../src/modules/impersonation/impersonation.repository.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { NotificationsRepository } from '../../src/modules/notifications/notifications.repository.js';
import { PushSubscriptionsRepository } from '../../src/modules/push/push-subscriptions.repository.js';
import {
  RETENTION_LIMITS,
  RetentionSweepProcessor,
} from '../../src/modules/retention/retention-sweep.processor.js';
import {
  oldRowsQuery,
  RetentionRepository,
} from '../../src/modules/retention/retention.repository.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS } from './support/wait.js';

// No api: its own timers end support sign-ins.
const stand = useStand({ instances: [], realtime: false });

const DAY_MS = 24 * 60 * 60_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);
const prisma = () => stand.prisma as unknown as PrismaService;

const sweep = (limits = RETENTION_LIMITS) =>
  // The queue is only used to register the scheduler at bootstrap, which the test never does.
  new RetentionSweepProcessor(
    new RetentionRepository(prisma()),
    new MetricsService(),
    {} as Queue,
  ).sweep(limits);

let workspaceId: string;
beforeEach(async () => {
  const slug = `it-${randomUUID().slice(0, 8)}`;
  ({ id: workspaceId } = await stand.prisma.workspace.create({ data: { name: slug, slug } }));
});

async function user(data: Partial<Prisma.UserCreateInput> = {}): Promise<string> {
  const email = `${randomUUID()}@users.invalid`;
  const { id } = await stand.prisma.user.create({
    data: { name: 'Ada', email, passwordHash: '!', ...data },
  });
  return id;
}

type SessionData = Partial<Prisma.SessionUncheckedCreateInput>;
async function session(userId: string, data: SessionData = {}): Promise<string> {
  const { id } = await stand.prisma.session.create({
    data: { userId, refreshTokenHash: 'test', expiresAt: daysAgo(-1), ...data },
  });
  return id;
}

/** Revoked `days` ago, last used a day before that. */
const revoked = (days: number): SessionData => ({
  revokedAt: daysAgo(days),
  lastUsedAt: daysAgo(days + 1),
  expiresAt: daysAgo(days - 7),
});

/** A person with a live session, so that none of their other sessions is the last one. */
async function person(): Promise<string> {
  const id = await user();
  await session(id);
  return id;
}

const sessionIds = async (...ids: string[]) => {
  const rows = await stand.prisma.session.findMany({
    where: { id: { in: ids } },
    select: { id: true },
  });
  return new Set(rows.map(({ id }) => id));
};

describe('sessions', () => {
  it('go 30 days after they were revoked, with their push rows', async () => {
    const userId = await person();
    const old = await session(userId, revoked(31));
    const recent = await session(userId, revoked(29));
    // The trigger deletes the push rows of a revoked session: these were left by something else.
    for (const sessionId of [old, recent]) {
      await stand.prisma.pushDevice.create({
        data: { userId, sessionId, platform: 'IOS', token: sessionId, appVersion: '1.0.0' },
      });
      await stand.prisma.pushSubscription.create({
        data: { userId, sessionId, endpoint: sessionId, p256dh: 'p', auth: 'a' },
      });
    }

    expect(await sweep()).toMatchObject({ sessions: 1 });

    expect(await sessionIds(old, recent)).toEqual(new Set([recent]));
    expect(await stand.prisma.pushDevice.findMany()).toMatchObject([{ sessionId: recent }]);
    expect(await stand.prisma.pushSubscription.findMany()).toMatchObject([{ sessionId: recent }]);
  });

  it('go 30 days after they expired, however old they are', async () => {
    const userId = await person();
    const createdAt = daysAgo(400);
    const lastUsedAt = daysAgo(50);
    const old = await session(userId, { createdAt, lastUsedAt, expiresAt: daysAgo(31) });
    const recent = await session(userId, { createdAt, lastUsedAt, expiresAt: daysAgo(29) });
    const live = await session(userId, { createdAt, lastUsedAt });

    expect(await sweep()).toMatchObject({ sessions: 1 });
    expect(await sessionIds(old, recent, live)).toEqual(new Set([recent, live]));
  });

  it('leave the last one of a person: it says when they were last active', async () => {
    const userId = await user();
    const first = await session(userId, revoked(200));
    const last = await session(userId, revoked(100));
    const admin = await user();
    const adminSession = await session(admin);
    // A support sign-in is not the person's activity, so it does not count as their last session.
    const support = await session(userId, {
      refreshTokenHash: null,
      impersonatorId: admin,
      parentSessionId: adminSession,
      lastUsedAt: daysAgo(50),
      expiresAt: daysAgo(50),
    });
    const lastActiveAt = async () =>
      (await new AdminOverviewRepository(prisma()).user(stand.prisma, userId, new Date()))
        ?.lastActiveAt;
    const before = await lastActiveAt();

    expect(await sweep()).toMatchObject({ sessions: 2 });
    expect(await sessionIds(first, last, support)).toEqual(new Set([last]));
    expect(before).toBeInstanceOf(Date);
    expect(await lastActiveAt()).toEqual(before);
  });

  it('stay while they keep a browser that was signed out from getting push', async () => {
    const userId = await person();
    const createdAt = daysAgo(60);
    const ended = await session(userId, { ...revoked(40), createdAt });
    // Saved before UL-810, so without its session, while `ended` was live.
    await stand.prisma.pushSubscription.create({
      data: { userId, endpoint: 'e', p256dh: 'p', auth: 'a', updatedAt: daysAgo(50) },
    });
    const listed = () => new PushSubscriptionsRepository(prisma()).listForUser(userId);
    expect(await listed()).toEqual([]);

    expect(await sweep()).toMatchObject({ sessions: 0 });
    expect(await listed()).toEqual([]);

    await stand.prisma.pushSubscription.deleteMany();
    expect(await sweep()).toMatchObject({ sessions: 1 });
    expect(await sessionIds(ended)).toEqual(new Set());
  });

  describe('of a support sign-in', () => {
    /** One that began 40 days ago, from a session of the admin that is still in use. */
    async function signIn(data: Partial<Prisma.ImpersonationUncheckedCreateInput>) {
      const admin = await user({ platformRole: 'PLATFORM_ADMIN' });
      const target = await person();
      const parentSessionId = await session(admin);
      const expiresAt = daysAgo(40);
      const sessionId = await session(target, {
        refreshTokenHash: null,
        impersonatorId: admin,
        parentSessionId,
        expiresAt,
      });
      const { id } = await stand.prisma.impersonation.create({
        data: {
          adminUserId: admin,
          targetUserId: target,
          parentSessionId,
          sessionId,
          reason: 'help',
          ticketRef: 'SUP-1',
          expiresAt,
          ...data,
        },
      });
      return { id, sessionId, parentSessionId };
    }

    it('go, and its journal row stays', async () => {
      const { id, parentSessionId } = await signIn({
        endedAt: daysAgo(40),
        endReason: 'EXPIRED',
      });
      expect(await sweep()).toMatchObject({ sessions: 1 });
      expect(await stand.prisma.impersonation.findUniqueOrThrow({ where: { id } })).toMatchObject({
        sessionId: null,
        parentSessionId,
        endReason: 'EXPIRED',
        reason: 'help',
      });
    });

    it('stay until its end is recorded, so that the recorded reason is true', async () => {
      const { id, sessionId, parentSessionId } = await signIn({});
      // The admin's own session has ended too, and is not their last one.
      await stand.prisma.session.update({ where: { id: parentSessionId }, data: revoked(39) });
      const { userId: admin } = await stand.prisma.session.findUniqueOrThrow({
        where: { id: parentSessionId },
      });
      await session(admin);

      expect(await sweep()).toMatchObject({ sessions: 0 });
      expect(await sessionIds(sessionId, parentSessionId)).toHaveProperty('size', 2);
      expect(await new ImpersonationRepository(prisma()).listStale()).toEqual([
        { id, reason: 'PARENT_ENDED' },
      ]);

      await stand.prisma.impersonation.update({
        where: { id },
        data: { endedAt: new Date(), endReason: 'PARENT_ENDED' },
      });
      await sweep();
      expect(await sessionIds(sessionId, parentSessionId)).toEqual(new Set());
      expect(await stand.prisma.impersonation.count({ where: { id } })).toBe(1);
    });
  });
});

describe('GitHub deliveries', () => {
  it('go 30 days after they were settled; one that is PENDING stays', async () => {
    const add = (deliveryId: string, data: Partial<Prisma.GithubDeliveryCreateInput>) =>
      stand.prisma.githubDelivery.create({
        data: { deliveryId, event: 'pull_request', payload: {}, receivedAt: daysAgo(60), ...data },
      });
    for (const status of ['DONE', 'IGNORED', 'FAILED'] as const) {
      await add(`${status}-old`, { status, processedAt: daysAgo(31) });
      await add(`${status}-recent`, { status, processedAt: daysAgo(29) });
    }
    await add('PENDING-new', { status: 'PENDING' });
    // Failed long ago and sent again now.
    await add('PENDING-again', { status: 'PENDING', processedAt: daysAgo(59) });
    // A check_suite that is not `completed`, or names no commit, waits for nothing.
    await add('suite', { event: 'check_suite', status: 'IGNORED', processedAt: daysAgo(31) });

    expect(await sweep()).toMatchObject({ github_deliveries: 4 });
    const left = await stand.prisma.githubDelivery.findMany({ orderBy: { deliveryId: 'asc' } });
    expect(left.map(({ deliveryId }) => deliveryId).sort()).toEqual([
      'DONE-recent',
      'FAILED-recent',
      'IGNORED-recent',
      'PENDING-again',
      'PENDING-new',
    ]);
  });
});

describe('AI requests', () => {
  it('go 30 days after they ended; an open one of any age stays', async () => {
    const add = (question: string, data: Partial<Prisma.AiRequestUncheckedCreateInput>) =>
      stand.prisma.aiRequest.create({
        data: {
          userId: DEFAULT_AUTHOR_ID,
          workspaceId,
          kind: 'QA',
          scope: {},
          question,
          clientRequestId: randomUUID(),
          priority: 1,
          createdAt: daysAgo(60),
          ...data,
        },
      });
    for (const status of ['DONE', 'ERROR', 'CANCELLED'] as const) {
      await add(`${status} old`, { status, finishedAt: daysAgo(31) });
      await add(`${status} recent`, { status, finishedAt: daysAgo(29) });
    }
    await add('without an end', { status: 'ERROR' });
    await add('QUEUED', { status: 'QUEUED' });
    await add('RUNNING', { status: 'RUNNING', startedAt: daysAgo(60) });

    expect(await sweep()).toMatchObject({ ai_requests: 4 });
    const left = await stand.prisma.aiRequest.findMany({ select: { question: true } });
    expect(left.map(({ question }) => question).sort()).toEqual([
      'CANCELLED recent',
      'DONE recent',
      'ERROR recent',
      'QUEUED',
      'RUNNING',
    ]);
  });
});

/** Notifications of one person, `count` of them made `days` ago; their ids are of that time. */
async function notifications(userId: string, days: number, count: number, readAt?: Date) {
  const createdAt = daysAgo(days);
  const first = firstUuidV7At(createdAt);
  await stand.prisma.notification.createMany({
    data: Array.from({ length: count }, (_, index) => ({
      id: `${first.slice(0, 24)}${randomUUID().slice(24)}`,
      userId,
      workspaceId,
      type: 'mention',
      entityType: 'MESSAGE',
      entityId: randomUUID(),
      payload: {},
      dedupeKey: `${String(days)}:${readAt ? 'read' : 'unread'}:${String(index)}`,
      createdAt,
      readAt: readAt ?? null,
    })),
  });
}

describe('notifications', () => {
  it('go 90 days after they were made, read or not', async () => {
    const userId = await user();
    await notifications(userId, 91, 1);
    await notifications(userId, 91, 1, daysAgo(1));
    await notifications(userId, 89, 1);
    await notifications(userId, 89, 1, daysAgo(80));

    expect(await sweep()).toMatchObject({ notifications: 2 });
    const left = await stand.prisma.notification.findMany({ select: { dedupeKey: true } });
    expect(left.map(({ dedupeKey }) => dedupeKey).sort()).toEqual(['89:read:0', '89:unread:0']);
  });

  it('go in batches up to the cap of a run, and the next run goes on', async () => {
    const userId = await user();
    await notifications(userId, 91, 8);
    const limits = { batch: 3, batches: 2, pauseMs: 0 };
    expect(await sweep(limits)).toMatchObject({ notifications: 6 });
    expect(await stand.prisma.notification.count()).toBe(2);
    expect(await sweep(limits)).toMatchObject({ notifications: 2 });
    expect(await sweep(limits)).toMatchObject({ notifications: 0 });
  });

  it('go once each when two workers sweep at once', async () => {
    const userId = await user();
    await notifications(userId, 91, 60);
    const limits = { batch: 5, batches: 50, pauseMs: 0 };
    const results = await Promise.all([sweep(limits), sweep(limits)]);
    expect(results.reduce((sum, result) => sum + (result.notifications ?? 0), 0)).toBe(60);
    expect(await stand.prisma.notification.count()).toBe(0);
  });

  it('that a request holds are left to the next run, without waiting for it', async () => {
    const userId = await user();
    await notifications(userId, 91, 2);
    const held = await stand.prisma.notification.findFirstOrThrow();
    await stand.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM notifications WHERE id = ${held.id}::uuid FOR UPDATE`;
        expect(await sweep()).toMatchObject({ notifications: 1 });
      },
      { timeout: LOCK_HOLD_TIMEOUT_MS },
    );
    expect(await sweep()).toMatchObject({ notifications: 1 });
  });
});

it('nothing people read hangs on a deleted row', async () => {
  // Every foreign key to the four tables, with what a delete does to the row that has it. A new one
  // that cascades to something people read must not get past this list.
  const keys = await stand.prisma.$queryRaw<{ key: string }[]>`
    SELECT conrelid::regclass || '.' || conname || ' '
      || CASE confdeltype WHEN 'c' THEN 'CASCADE' WHEN 'n' THEN 'SET NULL' ELSE confdeltype::text END
      AS key
    FROM pg_constraint
    WHERE contype = 'f' AND confrelid = ANY(ARRAY[
      'notifications', 'sessions', 'ai_requests', 'github_deliveries']::regclass[])`;
  expect(keys.map(({ key }) => key).sort()).toEqual([
    'impersonations.impersonations_parent_session_id_fkey SET NULL',
    'impersonations.impersonations_session_id_fkey SET NULL',
    'push_devices.push_devices_session_id_fkey CASCADE',
    'push_subscriptions.push_subscriptions_session_id_fkey CASCADE',
    'sessions.sessions_parent_session_id_fkey CASCADE',
  ]);
});

it('the history of a task stays, also of a move whose delivery is gone', async () => {
  const project = await stand.prisma.project.create({
    data: { workspaceId, key: 'WEB', name: 'Web' },
  });
  const column = await stand.prisma.boardColumn.create({
    data: { projectId: project.id, name: 'To do', category: 'TODO', position: 'a0' },
  });
  const task = await stand.prisma.task.create({
    data: {
      projectId: project.id,
      number: 1,
      title: 'Old',
      authorId: DEFAULT_AUTHOR_ID,
      columnId: column.id,
      position: 'a0',
    },
  });
  await stand.prisma.githubDelivery.create({
    data: {
      deliveryId: 'moved-it',
      event: 'pull_request',
      payload: {},
      status: 'DONE',
      processedAt: daysAgo(400),
    },
  });
  const createdAt = daysAgo(400);
  await stand.prisma.taskEvent.create({
    data: {
      taskId: task.id,
      actorType: 'GITHUB',
      kind: 'moved',
      deliveryId: 'moved-it',
      createdAt,
    },
  });
  expect(await sweep()).toMatchObject({ github_deliveries: 1 });
  expect(await stand.prisma.taskEvent.findMany()).toMatchObject([
    { deliveryId: 'moved-it', createdAt },
  ]);
});

describe('query plans', () => {
  type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;
  async function explain(db: Db, title: string, query: Prisma.Sql): Promise<string> {
    const rows = await db.$queryRaw<
      { 'QUERY PLAN': string }[]
    >`EXPLAIN (ANALYZE, BUFFERS) ${query}`;
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
    // For the pull request: the CI log is where the plans can be read.
    console.log(`${title}\n${plan}`);
    return plan;
  }

  it('the unread count uses the partial index', async () => {
    const userId = await user();
    await notifications(userId, 10, 5_000, daysAgo(5));
    await notifications(userId, 1, 3);
    await notifications(await user(), 1, 2_000, daysAgo(1));
    await stand.prisma.$executeRaw`ANALYZE notifications`;
    // The shape of the statement Prisma makes of `count()` in `countUnread`.
    const count = Prisma.sql`
      SELECT count(*) FROM (
        SELECT id FROM notifications WHERE user_id = ${userId}::uuid AND read_at IS NULL OFFSET 0
      ) AS sub`;
    expect(await new NotificationsRepository(prisma()).countUnread(userId)).toBe(3);

    expect(await explain(stand.prisma, 'Unread count', count)).toContain(
      'notifications_user_id_unread_idx',
    );
    const rollback = new Error('rollback');
    await expect(
      stand.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`DROP INDEX notifications_user_id_unread_idx`;
        const before = await explain(tx, 'Unread count without the index', count);
        // It reads the 5000 read ones too, or even the 2000 of the other person.
        expect(before).toMatch(/Rows Removed by Filter: [57]000/);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });

  it('old notifications are found by the primary key, stored results by their index', async () => {
    const userId = await user();
    await notifications(userId, 91, 10);
    await notifications(userId, 1, 5_000);
    await stand.prisma.$executeRaw`ANALYZE notifications`;
    const found = await explain(
      stand.prisma,
      'Old notifications',
      oldRowsQuery.notifications(daysAgo(90), 1_000),
    );
    expect(found).toMatch(/notifications_pkey[^]*Index Cond: \(id </);

    await stand.prisma.$transaction(async (tx) => {
      // On an empty table the planner would rather read it whole.
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
      const before = daysAgo(30);
      await explain(tx, 'Old sessions', oldRowsQuery.sessions(before, 1_000));
      await explain(tx, 'Old AI requests', oldRowsQuery.ai_requests(before, 1_000));
      const deliveries = oldRowsQuery.github_deliveries(before, 1_000);
      expect(await explain(tx, 'Old deliveries', deliveries)).toContain(
        'github_deliveries_check_suite_commit_idx',
      );
    });
  });
});
