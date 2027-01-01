// UL-357: the pace of the bot on a real Redis and BullMQ, with two workers and Telegram faked by a grammY
// transformer (test/no-telegram.setup.ts makes a real call impossible). What one worker learns from a 429
// holds for the other, and messages to one chat keep their distance whoever sends them. What each answer
// makes of a delivery is in telegram-delivery.int-spec.ts, random orders in
// src/modules/notifications/delivery/quiet-time.model.spec.ts.
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INSTANCE_ID } from '../../src/core/instance/instance-id.provider.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { DeliveryScheduleService } from '../../src/modules/notifications/delivery/delivery-schedule.service.js';
import {
  telegramJobId,
  type TelegramSendJob,
} from '../../src/modules/notifications/delivery/delivery.js';
import { NotificationDeliveryRepository } from '../../src/modules/notifications/delivery/notification-delivery.repository.js';
import {
  CHAT_STEP_MS,
  TELEGRAM_LIMITER,
  TelegramPace,
} from '../../src/modules/notifications/delivery/telegram-pace.js';
import { TelegramSender } from '../../src/modules/telegram/telegram-sender.js';
import { WorkerModule } from '../../src/worker.module.js';
import { useStand } from './support/stand.js';
import { caseTimeout, waitFor } from './support/wait.js';

// Test-only values in BotFather's and `openssl rand -hex 32`'s shape; no real bot.
vi.hoisted(() => {
  process.env.TELEGRAM_BOT_TOKEN = `868686:${'int-fake-telegram-token'.padEnd(35, 'p')}`;
  process.env.TELEGRAM_WEBHOOK_SECRET = 'int-fake-telegram-webhook-secret-0123456789abcdef';
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const ANN = DEFAULT_AUTHOR_ID;
const CHAT = 777_000_000_357n;
const HOUR_MS = 60 * 60_000;
/** Only a pause counts higher than the limiter itself (`Queue.rateLimit`). */
const PAUSED = 2;
/**
 * Between a turn and the call there are queries: that much two calls may come closer on a slow machine.
 * Without the pace they would be some 40 ms apart, so less than half a step is enough to tell.
 */
const TOLERANCE_MS = 500;

interface Call {
  at: number;
  chat: string;
}
/** Every call of both workers to the fake Telegram. */
const calls: Call[] = [];
const ACCEPTED = { ok: true, result: {} };
const flood = (retry_after: number) => ({
  ok: false,
  error_code: 429,
  description: `Too Many Requests: retry after ${String(retry_after)}`,
  parameters: { retry_after },
});
const BLOCKED = {
  ok: false,
  error_code: 403,
  description: 'Forbidden: bot was blocked by the user',
};
let answer: () => object;
let sends: Queue<TelegramSendJob>;
const closing: (() => unknown)[] = [];

beforeEach(() => {
  calls.length = 0;
  answer = () => ACCEPTED;
  sends = new Queue(QUEUES.telegramSend, { connection: { url: process.env.REDIS_URL! } });
});

afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  await sends.close();
});

/** Two whole workers on one Redis, as after `docker compose up --scale worker=2`. */
async function twoWorkers(): Promise<void> {
  for (const instance of ['test-worker-1', 'test-worker-2']) {
    const module: TestingModule = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(INSTANCE_ID)
      .useValue(instance)
      .compile();
    closing.push(() => module.close());
    const { api } = module.get(TelegramSender, { strict: false });
    if (api === undefined) throw new Error('TELEGRAM_* did not reach the sender: no bot');
    api.config.use((_previous, _method, payload) => {
      calls.push({ at: Date.now(), chat: (payload as unknown as { chat_id: string }).chat_id });
      return Promise.resolve(answer()) as never;
    });
    await module.init();
  }
}

/** A project of Ann, and people in it with a linked chat and a task each. */
async function project() {
  const unique = randomUUID().slice(0, 8);
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: unique,
      slug: `ul357-${unique}`,
      members: { create: { userId: ANN, role: 'MEMBER' } },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          members: { create: { userId: ANN, role: 'MEMBER' } },
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    include: { projects: { include: { boardColumns: true } } },
  });
  const { id: projectId, boardColumns } = workspace.projects[0]!;
  const columnId = boardColumns.find(({ category }) => category === 'TODO')!.id;
  let made = 0;
  return async function person() {
    made += 1;
    const chat = CHAT + BigInt(made);
    const { id } = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: `person ${String(made)}`,
        email: `person-${String(made)}-${unique}@users.invalid`,
        passwordHash: '!',
        tz: 'UTC',
        locale: 'en',
        telegramChatId: chat,
        telegramLinkedAt: new Date(Date.now() - HOUR_MS),
        workspaceMemberships: { create: { workspaceId: workspace.id, role: 'MEMBER' } },
        projectMemberships: { create: { projectId, role: 'MEMBER' } },
      },
      select: { id: true },
    });
    const { id: taskId } = await stand.prisma.task.create({
      data: {
        projectId,
        number: made,
        title: 'Ship it',
        authorId: ANN,
        assigneeId: id,
        columnId,
        position: `a${String(made)}`,
      },
      select: { id: true },
    });
    /** A notification with its delivery and job, as the deliver step leaves them. */
    const notified = async (): Promise<string> => {
      const notification = await stand.prisma.notification.create({
        data: {
          userId: id,
          workspaceId: workspace.id,
          actorId: ANN,
          type: 'task_assigned',
          entityType: 'TASK',
          entityId: taskId,
          payload: {},
          dedupeKey: `assign:${randomUUID()}`,
          deliveries: { create: { channel: 'TELEGRAM', userId: id } },
        },
        select: { id: true },
      });
      await schedules().enqueue(notification.id);
      return notification.id;
    };
    return { id, chat: chat.toString(), notified };
  };
}

function schedules(): DeliveryScheduleService {
  const deliveries = new NotificationDeliveryRepository(stand.prisma as unknown as PrismaService);
  return new DeliveryScheduleService(deliveries, sends, {} as Queue);
}

const delivery = (notificationId: string) =>
  stand.prisma.notificationDelivery.findUniqueOrThrow({
    where: { notificationId_channel: { notificationId, channel: 'TELEGRAM' } },
    select: { state: true, skipReason: true, sendAfter: true },
  });

async function allSent(ids: string[]): Promise<void> {
  await waitFor(async () => {
    const rows = await Promise.all(ids.map(delivery));
    expect(rows.map(({ state }) => state)).toEqual(ids.map(() => 'SENT'));
  });
}

describe('TelegramPace on one Redis (UL-357)', () => {
  function pace(): TelegramPace {
    const created = new TelegramPace(stand.apps[0]!.get(ConfigService), sends);
    closing.push(() => {
      created.onApplicationShutdown();
    });
    return created;
  }

  it('gives one turn a step in a chat to all workers together, and leaves other chats alone', async () => {
    const [one, two] = [pace(), pace()];
    const turns = await Promise.all([one.take(1n), two.take(1n), one.take(1n), two.take(1n)]);
    expect(turns.map(({ kind }) => kind).sort()).toEqual(['busy', 'busy', 'busy', 'free']);
    const busy = turns.find((turn) => turn.kind === 'busy')!;
    expect(busy.ms).toBeGreaterThan(0);
    expect(busy.ms).toBeLessThanOrEqual(CHAT_STEP_MS);
    await expect(two.take(2n)).resolves.toMatchObject({ kind: 'free' });
    await new Promise((resolve) => setTimeout(resolve, CHAT_STEP_MS + 20));
    await expect(two.take(1n)).resolves.toMatchObject({ kind: 'free' });
  });

  it('the step to the next call counts from the start of the call, not from the turn', async () => {
    const [one, two] = [pace(), pace()];
    await two.take(2n); // Connects.
    await one.take(1n);
    // A claim that takes most of the step.
    await new Promise((resolve) => setTimeout(resolve, CHAT_STEP_MS - 200));
    one.began(1n);
    // The same connection, so this comes after it.
    await one.take(2n);
    const turn = await two.take(1n);
    expect(turn.kind).toBe('busy');
    expect((turn as { ms: number }).ms).toBeGreaterThan(300);
  });

  it('a pause holds for every worker and chat, and a shorter one does not cut it', async () => {
    const [one, two] = [pace(), pace()];
    await one.pause(60_000);
    await two.pause(1_000);
    expect(await sends.getRateLimitTtl(PAUSED)).toBeGreaterThan(50_000);
    await expect(two.take(1n)).resolves.toEqual({ kind: 'paused' });
    await expect(one.take(2n)).resolves.toEqual({ kind: 'paused' });

    // The queue forgot it: whoever asks for a turn stops the queue again, for what is left.
    await sends.removeRateLimitKey();
    expect(await sends.getRateLimitTtl(PAUSED)).toBe(0);
    await two.take(1n);
    expect(await sends.getRateLimitTtl(PAUSED)).toBeGreaterThan(50_000);
  });

  it('a pause ends by itself', async () => {
    const one = pace();
    const from = Date.now();
    await one.pause(1_500);
    await expect(one.take(1n)).resolves.toEqual({ kind: 'paused' });
    await waitFor(async () => {
      await expect(one.take(1n)).resolves.toMatchObject({ kind: 'free' });
    });
    // Not before its time, give or take the rounding of two clocks.
    expect(Date.now() - from).toBeGreaterThanOrEqual(1_490);
    await waitFor(async () => {
      expect(await sends.getRateLimitTtl(PAUSED)).toBe(0);
    });
  });
});

describe('two workers with one bot (UL-357)', () => {
  it(
    'keep a step between the messages to one person, and spend no try on the wait',
    async () => {
      const person = await project();
      const { chat, notified } = await person();
      await twoWorkers();
      const ids = [await notified(), await notified(), await notified(), await notified()];
      // The last one sleeps for its place: not failed, its try unspent, its time as it was.
      const before = await delivery(ids[3]!);
      await waitFor(async () => {
        const job = await sends.getJob(telegramJobId(ids[3]!));
        expect(await job?.isDelayed()).toBe(true);
        expect(job?.attemptsMade).toBe(0);
      });
      expect(await delivery(ids[3]!)).toEqual(before);
      await allSent(ids);
      expect(calls.map((call) => call.chat)).toEqual([chat, chat, chat, chat]);
      for (const [n, { at }] of calls.slice(1).entries()) {
        expect(at - calls[n]!.at).toBeGreaterThanOrEqual(CHAT_STEP_MS - TOLERANCE_MS);
      }
    },
    caseTimeout(2),
  );

  it(
    'share the pace of the whole bot',
    async () => {
      const person = await project();
      const people: Awaited<ReturnType<typeof person>>[] = [];
      // So many that the pace takes much longer than the tolerance.
      for (let n = 0; n < 40; n += 1) people.push(await person());
      await twoWorkers();
      const ids = await Promise.all(people.map(({ notified }) => notified()));
      await allSent(ids);
      expect(calls).toHaveLength(40);
      const took = calls.at(-1)!.at - calls[0]!.at;
      expect(took).toBeGreaterThanOrEqual(39 * TELEGRAM_LIMITER.duration - TOLERANCE_MS);
    },
    caseTimeout(1),
  );

  it(
    'both stop for retry_after when one is told to, then send everything once',
    async () => {
      const person = await project();
      const [ann, bob, eve] = [await person(), await person(), await person()];
      let told = 0;
      answer = () => {
        if (told > 0) return ACCEPTED;
        told = Date.now();
        return flood(4);
      };
      await twoWorkers();
      const first = await ann.notified();
      await waitFor(async () => {
        expect(await sends.getRateLimitTtl(PAUSED)).toBeGreaterThan(0);
      });
      // What comes during the pause waits too, and in the meantime no job is held by a worker.
      const ids = [first, await bob.notified(), await eve.notified()];
      await waitFor(async () => {
        expect(await sends.getJobCountByTypes('active')).toBe(0);
        expect(await sends.getJobCountByTypes('waiting')).toBe(3);
      });
      expect(await delivery(first)).toMatchObject({ state: 'PENDING', skipReason: null });
      expect((await sends.getJob(telegramJobId(first)))?.attemptsMade).toBe(0);
      expect(calls).toHaveLength(1);

      await allSent(ids);
      expect(calls).toHaveLength(4);
      for (const { at } of calls.slice(1)) expect(at - told).toBeGreaterThanOrEqual(4_000);
    },
    caseTimeout(3),
  );

  it(
    'send nothing after the pause to a person whose quiet time began in it',
    async () => {
      const person = await project();
      const { id, notified } = await person();
      answer = () => flood(2);
      await twoWorkers();
      const message = await notified();
      await waitFor(async () => {
        expect(await sends.getRateLimitTtl(PAUSED)).toBeGreaterThan(0);
      });
      const dndUntil = new Date(Date.now() + HOUR_MS);
      await stand.prisma.user.update({ where: { id }, data: { dndUntil } });
      answer = () => ACCEPTED;
      await waitFor(async () => {
        expect(await delivery(message)).toMatchObject({ state: 'PENDING', sendAfter: dndUntil });
        expect(await sends.getJobState(telegramJobId(message))).toBe('delayed');
      });
      expect(calls).toHaveLength(1);
    },
    caseTimeout(2),
  );

  it(
    'ask a chat that blocked the bot once, unlink it and skip the rest',
    async () => {
      const person = await project();
      const { id, notified } = await person();
      answer = () => BLOCKED;
      await twoWorkers();
      const ids = [await notified(), await notified(), await notified()];
      await waitFor(async () => {
        const rows = await Promise.all(ids.map(delivery));
        expect(rows.map(({ skipReason }) => skipReason).sort()).toEqual([
          'blocked',
          'not_linked',
          'not_linked',
        ]);
      });
      expect(calls).toHaveLength(1);
      const user = await stand.prisma.user.findUniqueOrThrow({ where: { id } });
      expect(user).toMatchObject({ telegramChatId: null, telegramLinkedAt: null });
      await waitFor(async () => {
        expect(await sends.getJobCountByTypes('waiting', 'delayed', 'active', 'failed')).toBe(0);
      });
    },
    caseTimeout(2),
  );
});
