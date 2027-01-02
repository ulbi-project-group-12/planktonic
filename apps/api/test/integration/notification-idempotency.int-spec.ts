// UL-359: a repeat gives one notification and one message, over the whole chain on a real Postgres and
// Redis: the scan job, the outbox relay, `task.due_soon`, `notify.deliver` and `telegram.send`, run by
// real workers with Telegram faked by a grammY transformer (test/no-telegram.setup.ts makes a real
// call impossible). What one step does with a repeat is in that step's own specs (task-deadline,
// task-notifications, telegram-delivery); here only the queues carry the work between the steps.
// Run with `pnpm test:integration`.
import { randomUUID } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTANCE_ID } from '../../src/core/instance/instance-id.provider.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { telegramJobId } from '../../src/modules/notifications/delivery/delivery.js';
import { NotificationDeliveryRepository } from '../../src/modules/notifications/delivery/notification-delivery.repository.js';
import { NotificationService } from '../../src/modules/notifications/notification.service.js';
import {
  TASK_DEADLINE_JOB,
  TASK_DEADLINE_SCHEDULER_ID,
} from '../../src/modules/tasks/task-deadline.processor.js';
import { TelegramSender } from '../../src/modules/telegram/telegram-sender.js';
import { WorkerModule } from '../../src/worker.module.js';
import { useStand } from './support/stand.js';
import { caseTimeout, waitFor } from './support/wait.js';

// Test-only values in BotFather's and `openssl rand -hex 32`'s shape; no real bot.
vi.hoisted(() => {
  process.env.TELEGRAM_BOT_TOKEN = `595959:${'int-fake-telegram-token'.padEnd(35, 'i')}`;
  process.env.TELEGRAM_WEBHOOK_SECRET = 'int-fake-telegram-webhook-secret-0123456789abcdef';
});

const stand = useStand({ instances: [], realtime: false });

const ANN = DEFAULT_AUTHOR_ID;
const CHAT = 777_000_000_359n;
const DAY_MS = 24 * 60 * 60_000;
/** More than the deadline scenario takes: it must not cross midnight UTC. */
const SCENARIO_MS = 60_000;

/** How long to sleep first, so that `needed` ms pass without reaching the next midnight UTC. */
const pastMidnight = (now: number, needed: number): number => {
  const left = DAY_MS - (now % DAY_MS);
  return left < needed ? left + 1_000 : 0;
};

const ACCEPTED = { ok: true, result: {} };
const refusal = (error_code: number, description: string, parameters?: object) => ({
  ok: false,
  error_code,
  description,
  parameters,
});

/** Every call to the fake Telegram, of all workers, and what it answers. */
const calls: string[] = [];
let answer: () => object | Promise<object>;

let queues: Record<'deadlines' | 'relay' | 'dueSoon' | 'deliver' | 'sends', Queue>;
const workers: TestingModule[] = [];

beforeEach(() => {
  calls.length = 0;
  answer = () => ACCEPTED;
  const queue = (name: string) => new Queue(name, { connection: { url: process.env.REDIS_URL! } });
  queues = {
    deadlines: queue(QUEUES.tasksDeadline),
    relay: queue(QUEUES.outboxRelay),
    dueSoon: queue(QUEUES.taskDueSoon),
    deliver: queue(QUEUES.notifyDeliver),
    sends: queue(QUEUES.telegramSend),
  };
});

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.close();
  await Promise.all(Object.values(queues).map((queue) => queue.close()));
});

/**
 * Whole workers on one Redis. Their hourly scan is taken off the schedule, so that the only scans are
 * the ones a test adds.
 */
async function startWorkers(count = 1): Promise<TestingModule[]> {
  const started: TestingModule[] = [];
  for (let n = 1; n <= count; n += 1) {
    const module = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(INSTANCE_ID)
      .useValue(`test-worker-${String(n)}`)
      .compile();
    workers.push(module);
    started.push(module);
    const { api } = module.get(TelegramSender, { strict: false });
    if (api === undefined) throw new Error('TELEGRAM_* did not reach the sender: no bot');
    api.config.use((_previous, _method, payload) => {
      calls.push((payload as unknown as { text: string }).text);
      return Promise.resolve(answer()) as never;
    });
    await module.init();
    // Every worker puts the scan on the schedule as it starts, so each one is waited for in turn.
    await waitFor(async () => {
      expect(await queues.deadlines.getJobScheduler(TASK_DEADLINE_SCHEDULER_ID)).toBeDefined();
    });
    await queues.deadlines.removeJobScheduler(TASK_DEADLINE_SCHEDULER_ID);
    await waitFor(async () => {
      expect(await queues.deadlines.getJobCountByTypes('waiting', 'delayed', 'active')).toBe(0);
    });
  }
  return started;
}

/** A task of Bob's, who has a linked chat and may read it. */
async function seed(dueAt: Date | null) {
  const unique = randomUUID().slice(0, 8);
  const { id: bob } = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'bob',
      email: `bob-${unique}@users.invalid`,
      passwordHash: '!',
      tz: 'UTC',
      locale: 'en',
      telegramChatId: CHAT,
      telegramLinkedAt: new Date(),
    },
    select: { id: true },
  });
  const members = {
    create: [ANN, bob].map((userId) => ({ userId, role: 'MEMBER' as const })),
  };
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: unique,
      slug: `ul359-${unique}`,
      members,
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members,
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    include: { projects: { include: { boardColumns: true } } },
  });
  const project = workspace.projects[0]!;
  const { id: taskId } = await stand.prisma.task.create({
    data: {
      projectId: project.id,
      number: 1,
      title: 'Ship it',
      authorId: ANN,
      assigneeId: bob,
      columnId: project.boardColumns.find(({ category }) => category === 'TODO')!.id,
      position: 'a0',
      dueAt,
    },
    select: { id: true },
  });
  return { bob, taskId, workspaceId: workspace.id };
}

const outboxRows = (type: string) =>
  stand.prisma.outbox.findMany({ where: { type }, orderBy: { id: 'asc' } });

const deliveries = () =>
  stand.prisma.notificationDelivery.findMany({ select: { state: true, skipReason: true } });

const states = async (queue: Queue) =>
  queue.getJobCountByTypes('waiting', 'delayed', 'active', 'completed', 'failed');

/** Jobs that have not finished. */
const pending = (queue: Queue) => queue.getJobCountByTypes('waiting', 'delayed', 'active');

/** Adds a scan and returns what it announced. */
async function scan(): Promise<number> {
  return announcedBy((await queues.deadlines.add(TASK_DEADLINE_JOB, {})).id!);
}

async function announcedBy(jobId: string): Promise<number> {
  await waitFor(async () => {
    expect(await queues.deadlines.getJobState(jobId)).toBe('completed');
  });
  return ((await queues.deadlines.getJob(jobId))!.returnvalue as { announced: number }).announced;
}

/**
 * The relay ran and added the row, but was stopped before it marked it. It will add it again.
 */
async function forgetRelayed(id: string): Promise<void> {
  await stand.prisma.outbox.update({ where: { id }, data: { processedAt: null } });
  await waitFor(async () => {
    const row = await stand.prisma.outbox.findUniqueOrThrow({ where: { id } });
    expect(row.processedAt).not.toBeNull();
  });
}

/** The same, after the queue has dropped the finished job: its processor runs again. */
async function deliverAgain(queue: Queue, id: string): Promise<unknown> {
  await (await queue.getJob(id))!.remove();
  await forgetRelayed(id);
  await waitFor(async () => {
    expect(await queue.getJobState(id)).toBe('completed');
  });
  return (await queue.getJob(id))!.returnvalue;
}

async function allSent(count: number): Promise<void> {
  await waitFor(async () => {
    expect(await deliveries()).toEqual(Array(count).fill({ state: 'SENT', skipReason: null }));
    expect(await pending(queues.sends)).toBe(0);
  });
}

async function expectOne(rows: number): Promise<void> {
  expect(await stand.prisma.taskDueReminder.count()).toBe(rows);
  expect(await outboxRows('task.due_soon')).toHaveLength(rows);
  expect(await stand.prisma.notification.count()).toBe(rows);
  expect(await outboxRows('notification.created')).toHaveLength(rows);
  expect(await deliveries()).toHaveLength(rows);
  expect(calls).toHaveLength(rows);
}

describe('a repeated deadline reminder (UL-359)', () => {
  it('waits for the next day when too little of this one is left', () => {
    const midnight = Date.UTC(2030, 0, 2);
    expect(pastMidnight(midnight - SCENARIO_MS, SCENARIO_MS)).toBe(0);
    expect(pastMidnight(midnight - SCENARIO_MS + 1, SCENARIO_MS)).toBe(SCENARIO_MS + 999);
    expect(pastMidnight(midnight - 1, SCENARIO_MS)).toBe(1_001);
    expect(pastMidnight(midnight, SCENARIO_MS)).toBe(0);
  });

  it(
    'gives one notification and one message, and a second pair only for another day',
    async () => {
      // Both sides of the next midnight UTC are within the 24 hours the scan looks ahead, and are
      // two dates. Near the end of a day the first one would pass before the test is done.
      await new Promise((resolve) => setTimeout(resolve, pastMidnight(Date.now(), SCENARIO_MS)));
      const midnight = Math.floor(Date.now() / DAY_MS + 1) * DAY_MS;
      const started = await startWorkers(2);
      const { taskId } = await seed(new Date(midnight - 1));

      // Two workers at once: the first to announce is held inside its transaction until the other
      // one has either queued behind it in Postgres or got as far.
      let release = (): void => undefined;
      const released = new Promise<void>((resolve) => (release = resolve));
      let adding = 0;
      for (const module of started) {
        const outbox = module.get(OutboxService, { strict: false });
        const add = outbox.add.bind(outbox);
        vi.spyOn(outbox, 'add').mockImplementation(async (...args) => {
          if (args[1] === 'task.due_soon') {
            adding += 1;
            await released;
          }
          return add(...args);
        });
      }
      const both = await queues.deadlines.addBulk([
        { name: TASK_DEADLINE_JOB, data: {} },
        { name: TASK_DEADLINE_JOB, data: {} },
      ]);
      try {
        await waitFor(async () => {
          expect(adding).toBeGreaterThan(0);
          const blocked = await stand.prisma.$queryRaw<unknown[]>`
            SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
          expect(adding === 2 || blocked.length === 1).toBe(true);
        });
      } finally {
        release();
      }
      const raced = await Promise.all(both.map(({ id }) => announcedBy(id!)));
      expect(raced.sort()).toEqual([0, 1]);

      // Twice in a row.
      expect(await scan()).toBe(0);
      expect(await scan()).toBe(0);
      await allSent(1);
      await expectOne(1);

      // The relay adds the event again: while its finished job is kept, the job id makes that
      // nothing, and after that the dedupe key does.
      const [event] = await outboxRows('task.due_soon');
      await forgetRelayed(event!.id);
      expect(await states(queues.dueSoon)).toBe(1);
      await expect(deliverAgain(queues.dueSoon, event!.id)).resolves.toMatchObject({
        outcome: 'duplicate',
      });
      await expectOne(1);

      // The deadline moves to another UTC date: the documented second notice, once as well.
      await stand.prisma.task.update({
        where: { id: taskId },
        data: { dueAt: new Date(midnight) },
      });
      expect(await scan()).toBe(1);
      expect(await scan()).toBe(0);
      await allSent(2);
      await expectOne(2);
    },
    // The wait for the next day is a little longer than the scenario it makes room for.
    caseTimeout(16) + SCENARIO_MS + 1_000,
  );
});

describe('a repeated or retried telegram.send (UL-359)', () => {
  /** A worker, and a notification of Bob's about his task, written as every source writes it. */
  async function notified(before: () => Promise<unknown> = () => Promise.resolve()) {
    const [module] = await startWorkers();
    const { bob, taskId, workspaceId } = await seed(null);
    await before();
    await expect(
      module!.get(NotificationService, { strict: false }).notify({
        userId: bob,
        actorId: ANN,
        workspaceId,
        type: 'task_assigned',
        entityType: 'TASK',
        entityId: taskId,
        payload: {},
        dedupeKey: `assign:${taskId}`,
      }),
    ).resolves.toBe('created');
    const { id: notificationId } = await stand.prisma.notification.findFirstOrThrow();
    const [event] = await outboxRows('notification.created');
    return { module: module!, notificationId, eventId: event!.id };
  }

  const oneRow = async (state: string, skipReason: string | null = null) => {
    await waitFor(async () => {
      expect(await deliveries()).toEqual([{ state, skipReason }]);
    });
  };

  /** No job left that could call again, neither waiting nor failed. */
  const noJob = async () => {
    await waitFor(async () => {
      expect(await pending(queues.sends)).toBe(0);
    });
    expect(await queues.sends.getJobCountByTypes('failed')).toBe(0);
  };

  it(
    'the same event delivered twice: one job, one call, also after it was sent',
    async () => {
      // No job starts yet, so both deliveries meet the first one still waiting.
      const { eventId } = await notified(() => queues.sends.pause());
      await waitFor(async () => {
        expect(await queues.deliver.getJobState(eventId)).toBe('completed');
      });
      await deliverAgain(queues.deliver, eventId);
      expect(await pending(queues.sends)).toBe(1);

      await queues.sends.resume();
      await oneRow('SENT');
      await noJob();
      expect(calls).toHaveLength(1);

      await deliverAgain(queues.deliver, eventId);
      await noJob();
      await oneRow('SENT');
      expect(calls).toHaveLength(1);
    },
    caseTimeout(11),
  );

  it(
    'a 500: the message may have gone, so no second call, however often the event comes',
    async () => {
      answer = () => refusal(500, 'Internal Server Error');
      const { eventId } = await notified();
      await oneRow('FAILED', 'unknown_outcome');
      await noJob();

      answer = () => ACCEPTED;
      await deliverAgain(queues.deliver, eventId);
      await noJob();
      await oneRow('FAILED', 'unknown_outcome');
      expect(calls).toHaveLength(1);
    },
    caseTimeout(8),
  );

  it(
    'a refusal, retried by the job: one message is accepted, on the second call',
    async () => {
      // The second call is not answered until the job was looked at: once sent, it is removed.
      let release = (): void => undefined;
      const released = new Promise<void>((resolve) => (release = resolve));
      answer = () =>
        calls.length === 1 ? refusal(401, 'Unauthorized') : released.then(() => ACCEPTED);
      const { notificationId } = await notified();
      try {
        await waitFor(() => {
          expect(calls).toHaveLength(2);
        });
        const job = await queues.sends.getJob(telegramJobId(notificationId));
        expect(job?.attemptsMade).toBe(1);
      } finally {
        release();
      }
      await oneRow('SENT');
      await noJob();
      expect(calls).toHaveLength(2);
    },
    caseTimeout(5),
  );

  it(
    'a 429 with retry_after: the job waits, spends no try, and sends once',
    async () => {
      answer = () =>
        calls.length === 1
          ? refusal(429, 'Too Many Requests: retry after 8', { retry_after: 8 })
          : ACCEPTED;
      const { notificationId, eventId } = await notified();
      await waitFor(async () => {
        // Only a pause counts higher than the limiter itself.
        expect(await queues.sends.getRateLimitTtl(2)).toBeGreaterThan(0);
        expect(await pending(queues.sends)).toBe(1);
      });
      const job = await queues.sends.getJob(telegramJobId(notificationId));
      expect(job?.attemptsMade).toBe(0);
      await oneRow('PENDING');
      // A repeat during the pause adds no second job to send when it ends.
      await deliverAgain(queues.deliver, eventId);
      expect(await pending(queues.sends)).toBe(1);

      await oneRow('SENT');
      await noJob();
      expect(calls).toHaveLength(2);
    },
    caseTimeout(8),
  );

  it(
    'a crash between the call and the mark: the retried job does not call again',
    async () => {
      let died = 0;
      const { eventId } = await notified(() => {
        const repository = workers[0]!.get(NotificationDeliveryRepository, { strict: false });
        vi.spyOn(repository, 'sent').mockImplementationOnce(() => {
          died += 1;
          return Promise.reject(new Error('the worker died'));
        });
        return Promise.resolve();
      });
      await waitFor(() => {
        expect(died).toBe(1);
      });
      // The retry comes after the first backoff and finds the row still in SENDING.
      await oneRow('FAILED', 'unknown_outcome');
      await noJob();
      await deliverAgain(queues.deliver, eventId);
      await noJob();
      expect(calls).toHaveLength(1);
    },
    caseTimeout(8),
  );
});
