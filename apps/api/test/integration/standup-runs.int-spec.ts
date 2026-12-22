// UL-371: the standup day is opened once. The api app saves the settings and keeps one Job
// Scheduler per configuration; the run itself is guarded by the (config_id, local_date) unique
// index, checked here by opening the same day twice, directly and through the worker.
import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Job, Queue } from 'bullmq';
import {
  ListChannelsResponseSchema,
  ListNotificationsResponse as ListNotificationsResponseSchema,
  StandupReminderNotificationPayload,
} from '@app/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { openStandupDay } from '../../prisma/standup-day.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { StandupRemindProcessor } from '../../src/modules/standups/standup-remind.processor.js';
import { StandupRunRepository } from '../../src/modules/standups/standup-run.repository.js';
import {
  STANDUP_REMIND_JOB,
  type StandupRemindJob,
} from '../../src/modules/standups/standup-schedule.js';
import { WorkerModule } from '../../src/worker.module.js';
import { authorization, postMessage } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const workers: TestingModule[] = [];

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.close();
});

async function fixture() {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const admin = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: `admin-${unique.slice(0, 6)}`,
      email: `admin-${unique}@example.test`,
      passwordHash: '!',
    },
  });
  const slug = `it-${unique}`;
  const workspace = await stand.prisma.workspace.create({
    data: { name: slug, slug, members: { create: { userId: admin.id, role: 'MEMBER' } } },
  });
  const project = await stand.prisma.project.create({
    data: {
      workspaceId: workspace.id,
      key: 'WEB',
      name: 'Website',
      members: { create: { userId: admin.id, role: 'ADMIN' } },
    },
  });
  const channel = await stand.prisma.channel.create({
    data: {
      workspaceId: workspace.id,
      projectId: project.id,
      type: 'PUBLIC',
      name: `daily-${unique.slice(0, 8)}`,
      createdById: admin.id,
    },
  });
  return { slug, admin, project, channel };
}

async function save(slug: string, userId: string, body: Record<string, unknown>) {
  const app = stand.apps[0]!;
  const response = await fetch(
    `${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/standup`,
    {
      method: 'PUT',
      headers: {
        authorization: await authorization(app, userId),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
  expect(response.status).toBe(200);
}

function settings(channelId: string, overrides: Record<string, unknown> = {}) {
  return {
    channelId,
    questions: [{ text: 'What did you do?' }, { text: 'What is blocking you?' }],
    localTime: '09:00',
    days: [1, 2, 3, 4, 5],
    tz: 'Asia/Vladivostok',
    enabled: true,
    ...overrides,
  };
}

async function listedChannel(slug: string, userId: string, channelId: string) {
  const app = stand.apps[0]!;
  const response = await fetch(
    `${await app.getUrl()}/api/workspaces/${slug}/projects/WEB/channels`,
    {
      headers: { authorization: await authorization(app, userId) },
    },
  );
  expect(response.status).toBe(200);
  const channels = ListChannelsResponseSchema.parse(await response.json());
  return channels.find((channel) => channel.id === channelId);
}

function remindQueue() {
  return stand.apps[0]!.get<Queue<StandupRemindJob>>(getQueueToken(QUEUES.standupRemind));
}

async function schedulersOf(configId: string) {
  const all = await remindQueue().getJobSchedulers();
  return all.filter((scheduler) => scheduler.key === `standup:${configId}`);
}

describe('standup runs (UL-371)', () => {
  it('keeps one scheduler per configuration across saves and drops it when switched off', async () => {
    const { slug, admin, project, channel } = await fixture();

    await save(slug, admin.id, settings(channel.id));
    await save(slug, admin.id, settings(channel.id, { localTime: '10:30' }));
    await save(slug, admin.id, settings(channel.id, { days: [1, 3] }));

    const config = await stand.prisma.standupConfig.findUniqueOrThrow({
      where: { projectId: project.id },
    });
    const schedulers = await schedulersOf(config.id);
    expect(schedulers).toHaveLength(1);
    expect(schedulers[0]).toMatchObject({ pattern: '0 9 * * 1,3', tz: 'Asia/Vladivostok' });

    await save(slug, admin.id, settings(channel.id, { enabled: false }));
    expect(await schedulersOf(config.id)).toHaveLength(0);
  });

  it('opens a 09:00 Vladivostok day once, dated by Vladivostok', async () => {
    const { slug, admin, project, channel } = await fixture();
    await save(slug, admin.id, settings(channel.id, { days: [4] }));
    const config = await stand.prisma.standupConfig.findUniqueOrThrow({
      where: { projectId: project.id },
    });
    const runs = new StandupRunRepository(stand.prisma as unknown as PrismaService);
    // Thursday 10 December, 09:00 in Vladivostok = Wednesday 9 December, 23:00 UTC.
    const at = new Date('2026-12-09T23:00:00.000Z');

    const [first, second] = await Promise.all([
      runs.openRun(config.id, at),
      runs.openRun(config.id, at),
    ]);
    const third = await runs.openRun(config.id, at);

    const statuses = [first.status, second.status, third.status].sort();
    expect(statuses).toEqual(['created', 'exists', 'exists']);
    const stored = await stand.prisma.standupRun.findMany({ where: { configId: config.id } });
    expect(stored).toHaveLength(1);
    expect(stored[0]!.localDate).toBe('2026-12-10');
    const roots = await stand.prisma.message.findMany({
      where: { channelId: channel.id, kind: 'STANDUP' },
    });
    expect(roots).toHaveLength(1);
    expect(roots[0]!.id).toBe(stored[0]!.threadRootId);
    expect(roots[0]!.authorId).toBe(admin.id);
    expect(roots[0]!.body).toContain('1. What did you do?');
  });

  it('skips a day outside the schedule and a switched-off standup', async () => {
    const { slug, admin, project, channel } = await fixture();
    await save(slug, admin.id, settings(channel.id, { days: [1] }));
    const config = await stand.prisma.standupConfig.findUniqueOrThrow({
      where: { projectId: project.id },
    });
    const runs = new StandupRunRepository(stand.prisma as unknown as PrismaService);
    const thursday = new Date('2026-12-09T23:00:00.000Z');

    await expect(runs.openRun(config.id, thursday)).resolves.toMatchObject({
      status: 'not_today',
    });
    await save(slug, admin.id, settings(channel.id, { days: [4], enabled: false }));
    await expect(runs.openRun(config.id, thursday)).resolves.toEqual({ status: 'disabled' });
    await expect(stand.prisma.standupRun.count()).resolves.toBe(0);
  });

  it('prepares a browser test also when the worker has opened the day already', async () => {
    const { slug, admin, project, channel } = await fixture();
    await save(slug, admin.id, settings(channel.id, { days: [4] }));
    const thursday = new Date('2026-12-09T23:00:00.000Z');

    await openStandupDay(stand.prisma, slug, project.key, thursday);
    await openStandupDay(stand.prisma, slug, project.key, thursday);
    await expect(stand.prisma.standupRun.count()).resolves.toBe(1);

    await save(slug, admin.id, settings(channel.id, { days: [4], enabled: false }));
    await expect(openStandupDay(stand.prisma, slug, project.key, thursday)).rejects.toThrow(
      'disabled',
    );
  });

  it('the worker turns a repeated job for the same day into one thread', async () => {
    const { slug, admin, project, channel } = await fixture();
    await save(slug, admin.id, settings(channel.id, { days: [1, 2, 3, 4, 5, 6, 7] }));
    const config = await stand.prisma.standupConfig.findUniqueOrThrow({
      where: { projectId: project.id },
    });
    const worker = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
    workers.push(worker);
    await worker.init();

    // Two jobs as if the schedule fired twice for the same moment (a retry, a duplicate). Both
    // carry the same due instant, as a scheduler's jobs do, so they name the same local day even
    // if processing crosses midnight in the configuration's time zone.
    const queue = remindQueue();
    const due = Date.now();
    const jobs = await Promise.all(
      [1, 2].map(() => queue.add(STANDUP_REMIND_JOB, { configId: config.id }, { prevMillis: due })),
    );
    await Promise.all(
      jobs.map(async (job) => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const state = await queue.getJobState(job.id!);
          if (state === 'completed') return;
          if (state === 'failed') throw new Error(`Job ${String(job.id)} failed`);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        throw new Error(`Job ${String(job.id)} did not finish`);
      }),
    );

    await expect(stand.prisma.standupRun.count({ where: { configId: config.id } })).resolves.toBe(
      1,
    );
    await expect(
      stand.prisma.message.count({ where: { channelId: channel.id, kind: 'STANDUP' } }),
    ).resolves.toBe(1);
  });

  it('reminds each project member once a day, and nobody who left or with the standup off', async () => {
    const { slug, admin, project, channel } = await fixture();
    const join = async (
      name: string,
      options: { inProject?: boolean; inWorkspace?: boolean; left?: Date } = {},
    ) => {
      const user = await stand.prisma.user.create({
        data: {
          emailVerifiedAt: new Date(),
          deactivatedAt: options.left,
          name,
          email: `${name}-${randomUUID()}@example.test`,
          passwordHash: '!',
          ...(options.inWorkspace !== false && {
            workspaceMemberships: { create: { workspaceId: project.workspaceId, role: 'MEMBER' } },
          }),
        },
        select: { id: true },
      });
      if (options.inProject !== false) {
        await stand.prisma.projectMember.create({
          data: { userId: user.id, projectId: project.id, role: 'MEMBER' },
        });
      }
      return user.id;
    };
    const bob = await join('bob');
    const carl = await join('carl');
    await join('gone', { left: new Date() });
    await join('outsider', { inProject: false });
    // A project row left behind by somebody no longer in the workspace.
    await join('departed', { inWorkspace: false });
    await save(slug, admin.id, settings(channel.id, { days: [1, 2, 3, 4, 5, 6, 7] }));
    const config = await stand.prisma.standupConfig.findUniqueOrThrow({
      where: { projectId: project.id },
    });
    const worker = await Test.createTestingModule({ imports: [WorkerModule] }).compile();
    workers.push(worker);
    await worker.init();
    const processor = worker.get(StandupRemindProcessor);
    const remind = (prevMillis: number) =>
      processor.process({
        data: { configId: config.id },
        opts: { prevMillis },
      } as Job<StandupRemindJob>);
    const reminders = () =>
      stand.prisma.notification.findMany({
        where: { type: 'standup_reminder' },
        orderBy: { userId: 'asc' },
      });
    // Far ahead, so the day is never already over when the test runs.
    const due = Date.parse('2099-12-09T23:00:00.000Z');

    await Promise.all([remind(due), remind(due)]);
    await remind(due);

    const rows = await reminders();
    expect(rows.map((row) => row.userId)).toEqual([admin.id, bob, carl].sort());
    const list = await fetch(`${await stand.apps[0]!.getUrl()}/api/notifications`, {
      headers: { authorization: await authorization(stand.apps[0]!, bob) },
    });
    const [item] = ListNotificationsResponseSchema.parse(await list.json()).items;
    expect(StandupReminderNotificationPayload.parse(item?.payload)).toMatchObject({
      configId: config.id,
      localDate: '2099-12-10',
      workspaceSlug: slug,
      projectKey: 'WEB',
    });

    await save(slug, admin.id, settings(channel.id, { enabled: false }));
    await remind(due + 86_400_000);
    await expect(reminders()).resolves.toHaveLength(3);
  });

  it("leaves the standup author's read pointer alone and never counts the standup as unread", async () => {
    const { slug, admin, project, channel } = await fixture();
    const colleague = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'colleague',
        email: 'colleague@example.test',
        passwordHash: '!',
      },
      select: { id: true },
    });
    await stand.prisma.workspaceMember.create({
      data: { userId: colleague.id, workspaceId: project.workspaceId, role: 'MEMBER' },
    });
    await stand.prisma.projectMember.create({
      data: { userId: colleague.id, projectId: project.id, role: 'MEMBER' },
    });
    await save(slug, admin.id, settings(channel.id, { days: [4, 5] }));
    const config = await stand.prisma.standupConfig.findUniqueOrThrow({
      where: { projectId: project.id },
    });
    const runs = new StandupRunRepository(stand.prisma as unknown as PrismaService);
    const pointer = () =>
      stand.prisma.channelReadState.findUnique({
        where: { userId_channelId: { userId: admin.id, channelId: channel.id } },
        select: { lastReadSeq: true },
      });

    expect(
      (await postMessage(stand.apps[0]!, channel.id, 'foreign', undefined, colleague.id)).status,
    ).toBe(201);
    const first = await runs.openRun(config.id, new Date('2026-12-09T23:00:00.000Z'));
    expect(first).toMatchObject({ status: 'created' });
    // Posted by the schedule, not by the admin, who has not opened the channel: the foreign
    // message stays unread.
    expect(await pointer()).toBeNull();
    expect(await listedChannel(slug, admin.id, channel.id)).toMatchObject({ unreadCount: 1 });

    await stand.prisma.channelReadState.create({
      data: { userId: admin.id, channelId: channel.id, lastReadSeq: 1n },
    });
    const second = await runs.openRun(config.id, new Date('2026-12-10T23:00:00.000Z'));
    expect(second).toMatchObject({ status: 'created' });

    expect(await listedChannel(slug, admin.id, channel.id)).toMatchObject({
      lastReadSeq: '1',
      unreadCount: 0,
    });
  });
});
