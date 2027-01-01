// UL-358: Telegram waits for the end of "do not disturb" and for working hours, on a real Postgres and
// BullMQ, with the clock and Telegram faked. The api's own repositories change the settings, their outbox
// events move what is held, and the jobs are taken from the queue one by one as a worker takes them.
// Races in a random order are in src/modules/notifications/delivery/quiet-time.model.spec.ts.
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { UpdateMeRequestSchema } from '@app/contracts';
import { DelayedError, type Job, Queue, Worker } from 'bullmq';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import { OutboxRepository } from '../../src/core/outbox/outbox.repository.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { DeliveryScheduleService } from '../../src/modules/notifications/delivery/delivery-schedule.service.js';
import {
  HELD_SPACING_MS,
  telegramJobId,
  type TelegramSendJob,
} from '../../src/modules/notifications/delivery/delivery.js';
import { NotificationDeliveryProcessor } from '../../src/modules/notifications/delivery/notification-delivery.processor.js';
import { NotificationDeliveryRepository } from '../../src/modules/notifications/delivery/notification-delivery.repository.js';
import { TelegramMessageService } from '../../src/modules/notifications/delivery/telegram-message.service.js';
import type { TelegramPace } from '../../src/modules/notifications/delivery/telegram-pace.js';
import {
  TelegramSendProcessor,
  type TelegramSendResult,
} from '../../src/modules/notifications/delivery/telegram-send.processor.js';
import { DndRepository } from '../../src/modules/notifications/dnd.repository.js';
import { WorkHoursRepository } from '../../src/modules/notifications/work-hours.repository.js';
import { TelegramLinkRepository } from '../../src/modules/telegram/telegram-link.repository.js';
import { TelegramLinkService } from '../../src/modules/telegram/telegram-link.service.js';
import { TelegramSender } from '../../src/modules/telegram/telegram-sender.js';
import { UsersRepository } from '../../src/modules/users/users.repository.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

// Test-only values in BotFather's and `openssl rand -hex 32`'s shape; no real bot.
vi.hoisted(() => {
  process.env.TELEGRAM_BOT_TOKEN = `858585:${'int-fake-telegram-token'.padEnd(35, 'q')}`;
  process.env.TELEGRAM_WEBHOOK_SECRET = 'int-fake-telegram-webhook-secret-0123456789abcdef';
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const ANN = DEFAULT_AUTHOR_ID;
const CHAT = 777_000_358n;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WEEKDAYS = { days: [1, 2, 3, 4, 5], start: '09:00', end: '18:00' };
const DAY = 24 * HOUR;
/**
 * 10:00 in UTC on the Friday after next. Counted from the real clock: the sweep goes by the clock of the
 * database, and to it what waits here must never be overdue. The zones that matter have no summer time.
 */
const FRIDAY = nextFriday(vi.getRealSystemTime() + 7 * DAY);
const MONDAY_9 = FRIDAY + 3 * DAY - HOUR;

function nextFriday(after: number): number {
  const day = new Date(after);
  day.setUTCDate(day.getUTCDate() + ((12 - day.getUTCDay()) % 7));
  return day.setUTCHours(10, 0, 0, 0);
}

const calls: string[] = [];
/** Jobs the send step left for `notify.deliver`; `relay` runs them. */
const retries: { name: string; data: unknown }[] = [];
let answer: () => Promise<unknown>;
let sends: Queue<TelegramSendJob>;
let taker: Worker<TelegramSendJob, TelegramSendResult>;

beforeEach(() => {
  // Only the clock: timers and sockets stay real.
  vi.useFakeTimers({ toFake: ['Date'], now: FRIDAY });
  calls.length = 0;
  retries.length = 0;
  answer = () => Promise.resolve({ ok: true, result: {} });
  const connection = { url: process.env.REDIS_URL! };
  sends = new Queue(QUEUES.telegramSend, { connection });
  taker = new Worker(QUEUES.telegramSend, undefined, { connection, autorun: false });
});

afterEach(async () => {
  vi.useRealTimers();
  await taker.close();
  await sends.close();
});

const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** A worker with its parts at hand, run by hand. */
function worker() {
  const prisma = stand.prisma as unknown as PrismaService;
  const app = stand.apps[0]!;
  const config = app.get(ConfigService);
  const sender = new TelegramSender(config);
  if (sender.api === undefined) throw new Error('TELEGRAM_* did not reach the sender: no bot');
  sender.api.config.use((_previous, _method, payload) => {
    calls.push((payload as unknown as { text: string }).text);
    return answer() as never;
  });
  const deliveries = new NotificationDeliveryRepository(prisma);
  const messages = new TelegramMessageService(deliveries, app.get(AccessService), config);
  const notify = {
    add: (name: string, data: unknown) => Promise.resolve(retries.push({ name, data })),
  } as unknown as Queue;
  const schedules = new DeliveryScheduleService(deliveries, sends, notify);
  const deliver = new NotificationDeliveryProcessor(
    deliveries,
    sender,
    schedules,
    {} as Queue,
    sends,
  );
  // The pace is the matter of telegram-pace.int-spec.ts: here every call has its turn.
  const pace = {
    take: () => Promise.resolve({ kind: 'free' }),
    began: () => undefined,
  } as unknown as TelegramPace;
  const links = new TelegramLinkService(new TelegramLinkRepository(prisma));
  const send = new TelegramSendProcessor(deliveries, messages, sender, schedules, pace, links);

  /** Runs the next job that is due as BullMQ would. Undefined when none is. */
  const runNext = async (): Promise<TelegramSendResult | 'asleep' | 'failed' | undefined> => {
    const token = randomUUID();
    const job = (await taker.getNextJob(token, { block: false })) as
      Job<TelegramSendJob, TelegramSendResult> | undefined;
    if (!job) return undefined;
    try {
      const result = await send.process(job, token);
      await job.moveToCompleted(result, token, false);
      return result;
    } catch (error) {
      if (error instanceof DelayedError) return 'asleep';
      await job.moveToFailed(error as Error, token, false);
      return 'failed';
    }
  };
  return {
    deliveries,
    messages,
    schedules,
    deliver: (notificationId: string) =>
      deliver.process({ name: 'created', data: { notificationId } } as unknown as Job),
    sweep: () => deliver.process({ name: 'sweep' } as unknown as Job),
    runNext,
    /** What the relay and `notify.deliver` do with the events of changed settings. */
    async relay(): Promise<number> {
      const events = await stand.prisma.outbox.findMany({
        where: { type: 'quiet_time.changed', processedAt: null },
      });
      for (const { id, payload } of events) {
        await deliver.process({ name: 'reschedule', data: payload } as unknown as Job);
        await stand.prisma.outbox.update({ where: { id }, data: { processedAt: new Date() } });
      }
      for (const job of retries.splice(0)) await deliver.process(job as unknown as Job);
      return events.length;
    },
  };
}

/** The api's own writers of the settings, with their events. */
function settings(userId: string) {
  const prisma = stand.prisma as unknown as PrismaService;
  const outbox = new OutboxService(new OutboxRepository(prisma));
  return {
    dnd: (until: number | null) =>
      new DndRepository(prisma, outbox).setUntil(userId, until === null ? null : new Date(until)),
    hours: (workHours: typeof WEEKDAYS | null) =>
      new WorkHoursRepository(prisma, outbox).set(userId, workHours),
    zone: (tz: string) =>
      new UsersRepository(prisma, outbox).updateProfile(
        userId,
        UpdateMeRequestSchema.parse({ tz }),
      ),
  };
}

/** Bob with a linked chat and a task of his own. */
async function person(chat = CHAT) {
  const unique = randomUUID().slice(0, 8);
  const { id: bob } = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'bob',
      email: `bob-${unique}@users.invalid`,
      passwordHash: '!',
      tz: 'UTC',
      locale: 'en',
      telegramChatId: chat,
      telegramLinkedAt: new Date(),
    },
    select: { id: true },
  });
  const members = { create: [ANN, bob].map((userId) => ({ userId, role: 'MEMBER' as const })) };
  const slug = `ul358-${unique}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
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
    },
    select: { id: true },
  });
  /** A notification made now, by the clock of the test. */
  const notified = async (): Promise<string> => {
    const { id } = await stand.prisma.notification.create({
      data: {
        userId: bob,
        workspaceId: workspace.id,
        actorId: ANN,
        type: 'task_assigned',
        entityType: 'TASK',
        entityId: taskId,
        payload: {},
        dedupeKey: `assign:${randomUUID()}`,
        createdAt: new Date(),
      },
      select: { id: true },
    });
    return id;
  };
  /** Many held at once, as the deliver step leaves them, but without their jobs. */
  const heldRows = async (count: number, from: number): Promise<void> => {
    const rows = await stand.prisma.notification.createManyAndReturn({
      data: Array.from({ length: count }, () => ({
        userId: bob,
        workspaceId: workspace.id,
        type: 'task_assigned',
        entityType: 'TASK',
        entityId: taskId,
        payload: {},
        dedupeKey: `assign:${randomUUID()}`,
      })),
      select: { id: true },
    });
    await stand.prisma.notificationDelivery.createMany({
      data: rows.map(({ id }, n) => ({
        notificationId: id,
        channel: 'TELEGRAM' as const,
        userId: bob,
        sendAfter: new Date(from + n * HELD_SPACING_MS),
      })),
    });
  };
  return { bob, notified, heldRows, ...settings(bob) };
}

const delivery = (notificationId: string) =>
  stand.prisma.notificationDelivery.findUniqueOrThrow({
    where: { notificationId_channel: { notificationId, channel: 'TELEGRAM' } },
    select: { state: true, skipReason: true, sendAfter: true },
  });
/** Fails when two held messages of the test leave less than one step apart. Returns their times. */
async function spaced(): Promise<number[]> {
  const rows = await stand.prisma.notificationDelivery.findMany({ orderBy: { sendAfter: 'asc' } });
  const times = rows.map(({ sendAfter }) => sendAfter.getTime() - FRIDAY);
  for (const [n, time] of times.slice(1).entries()) {
    expect(time - times[n]!).toBeGreaterThanOrEqual(HELD_SPACING_MS);
  }
  return times;
}
const jobState = (id: string) => sends.getJobState(telegramJobId(id));

describe('a notification in quiet time (UL-358)', () => {
  it('is in the center at once and reaches Telegram only when "do not disturb" ends', async () => {
    const { bob, notified, dnd } = await person();
    const { deliver, runNext } = worker();
    await dnd(FRIDAY + 2 * HOUR);
    const id = await notified();
    await deliver(id);

    expect(await stand.prisma.notification.count({ where: { userId: bob, readAt: null } })).toBe(1);
    expect(await delivery(id)).toMatchObject({
      state: 'PENDING',
      sendAfter: new Date(FRIDAY + 2 * HOUR),
    });
    wait(2 * HOUR - 1);
    await expect(runNext()).resolves.toBeUndefined();
    wait(1);
    await expect(runNext()).resolves.toBe('sent');
    await expect(runNext()).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(await delivery(id)).toMatchObject({ state: 'SENT' });
  });

  it('made on Friday evening waits for Monday morning, longer than the age cap', async () => {
    const { notified, hours } = await person();
    const { deliver, sweep, runNext } = worker();
    await hours(WEEKDAYS);
    const inside = await notified();
    await deliver(inside);
    await expect(runNext()).resolves.toBe('sent');

    wait(9 * HOUR);
    const evening = await notified();
    await deliver(evening);
    expect((await delivery(evening)).sendAfter).toEqual(new Date(MONDAY_9));
    vi.setSystemTime(MONDAY_9 - 1_000);
    await sweep();
    await expect(runNext()).resolves.toBeUndefined();
    wait(1_000);
    await expect(runNext()).resolves.toBe('sent');
    expect(calls).toHaveLength(2);
  });

  it('that was read meanwhile is not sent', async () => {
    const { notified, dnd } = await person();
    const { deliver, runNext } = worker();
    await dnd(FRIDAY + HOUR);
    const id = await notified();
    await deliver(id);
    await stand.prisma.notification.update({ where: { id }, data: { readAt: new Date() } });
    wait(HOUR);
    await expect(runNext()).resolves.toBe('skipped');
    expect(await delivery(id)).toMatchObject({ state: 'SKIPPED', skipReason: 'read' });
    expect(calls).toEqual([]);
  });

  it('a night of them leaves spaced out, the oldest first', async () => {
    const { notified, dnd } = await person();
    const { deliver, relay } = worker();
    await dnd(FRIDAY + HOUR);
    const ids: string[] = [];
    for (let n = 0; n < 4; n += 1) {
      const id = await notified();
      await deliver(id);
      ids.push(id);
    }
    const times = async () =>
      Promise.all(ids.map(async (id) => (await delivery(id)).sendAfter.getTime() - FRIDAY));
    expect(await times()).toEqual([0, 1, 2, 3].map((n) => HOUR + n * HELD_SPACING_MS));
    await dnd(FRIDAY + 3 * HOUR);
    await relay();
    // In the order they were made in, as before.
    expect(await times()).toEqual([0, 1, 2, 3].map((n) => 3 * HOUR + n * HELD_SPACING_MS));
  });

  it('hundreds of them keep a time each', async () => {
    const { notified, heldRows, dnd } = await person();
    const { deliver, relay } = worker();
    await dnd(FRIDAY + HOUR);
    await heldRows(450, FRIDAY + HOUR);
    for (let n = 0; n < 3; n += 1) await deliver(await notified());
    const times = await spaced();
    expect(times).toHaveLength(453);
    expect(times.at(-1)).toBe(HOUR + 452 * HELD_SPACING_MS);
    await dnd(FRIDAY + 2 * HOUR);
    await relay();
    expect((await spaced())[0]).toBe(2 * HOUR);
  });

  it('delivered at the same time keep a time each', async () => {
    const { notified, dnd } = await person();
    const { deliver } = worker();
    await dnd(FRIDAY + HOUR);
    const ids: string[] = [];
    for (let n = 0; n < 8; n += 1) ids.push(await notified());
    await Promise.all(ids.map((id) => deliver(id)));
    expect(await spaced()).toEqual(ids.map((_id, n) => HOUR + n * HELD_SPACING_MS));
  });

  it('one is placed only after another that is being placed right now', async () => {
    const { bob, notified, dnd } = await person();
    const { deliveries } = worker();
    const until = new Date(FRIDAY + HOUR);
    await dnd(until.getTime());
    const [first, second] = [await notified(), await notified()];
    const row = { channel: 'TELEGRAM' as const, userId: bob, sendAfter: new Date() };
    await stand.prisma.notificationDelivery.create({ data: { ...row, notificationId: second } });
    let placed: Promise<Date | null> | undefined;
    try {
      await stand.prisma.$transaction(
        async (tx) => {
          // What the other worker does: the lock of the person, then its place.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`telegram_places:${bob}`}))`;
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          await tx.notificationDelivery.create({
            data: { ...row, notificationId: first, sendAfter: until },
          });
          placed = deliveries.hold(second, bob, until);
          await waitFor(async () => {
            if ((await waitingOn(stand.prisma, holder!.pid)) === null) {
              throw new Error('The second one does not wait for the lock yet');
            }
          });
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );
      await expect(placed).resolves.toEqual(new Date(until.getTime() + HELD_SPACING_MS));
    } finally {
      await placed?.catch(() => {});
    }
  });

  it('held again, or after one of them is gone, keep a time each', async () => {
    const { bob, notified, dnd } = await person();
    const { deliver, deliveries } = worker();
    const until = new Date(FRIDAY + HOUR);
    await dnd(until.getTime());
    const ids: string[] = [];
    for (let n = 0; n < 4; n += 1) {
      ids.push(await notified());
      await deliver(ids[n]!);
    }
    // Its own place is free for it.
    await deliveries.hold(ids[1]!, bob, until);
    expect(await spaced()).toEqual([0, 1, 2, 3].map((n) => HOUR + n * HELD_SPACING_MS));
    await stand.prisma.notification.delete({ where: { id: ids[2]! } });
    for (let n = 0; n < 2; n += 1) await deliver(await notified());
    expect(await spaced()).toEqual([0, 1, 2, 3, 4].map((n) => HOUR + n * HELD_SPACING_MS));
  });

  it('that still wait for another end neither share a time with a new one nor push it back', async () => {
    const { bob, notified, heldRows, dnd } = await person();
    const { deliver, deliveries } = worker();
    // Rows of an older end, off the grid of the new one, and not moved yet.
    await heldRows(3, FRIDAY + HOUR + 2_000);
    await dnd(FRIDAY + HOUR);
    const first = await notified();
    await deliver(first);
    expect((await delivery(first)).sendAfter).toEqual(new Date(FRIDAY + HOUR));
    await deliver(await notified());
    await spaced();
    // A later end, one second after the last of the rows that wait for the earlier one.
    await deliveries.hold(first, bob, new Date(FRIDAY + HOUR + 7_500));
    expect(await spaced()).toHaveLength(5);
  });
});

describe('settings that change while a message waits (UL-358)', () => {
  it('clearing "do not disturb" sends the held messages without waiting for its old end', async () => {
    const { notified, dnd } = await person();
    const { deliver, relay, runNext } = worker();
    await dnd(FRIDAY + 5 * HOUR);
    const ids = [await notified(), await notified()];
    for (const id of ids) await deliver(id);
    wait(MINUTE);
    await expect(runNext()).resolves.toBeUndefined();

    await dnd(null);
    expect(await relay()).toBe(2);
    await expect(runNext()).resolves.toBe('sent');
    wait(HELD_SPACING_MS);
    await expect(runNext()).resolves.toBe('sent');
    expect(calls).toHaveLength(2);
  });

  it('the same change handled again and again keeps the steps between the messages', async () => {
    const { bob, notified, dnd } = await person();
    const { deliver, relay, schedules, runNext } = worker();
    await dnd(FRIDAY + 5 * HOUR);
    const ids = [await notified(), await notified(), await notified()];
    for (const id of ids) await deliver(id);
    const times = async () =>
      Promise.all(ids.map(async (id) => (await delivery(id)).sendAfter.getTime() - FRIDAY));
    const steps = [0, 1, 2].map((n) => n * HELD_SPACING_MS);
    // Two events at the same moment.
    await dnd(null);
    expect(await relay()).toBe(2);
    expect(await times()).toEqual(steps);
    // The first is due and not sent yet, then it is sent; then the second is due.
    wait(100);
    await schedules.reschedule(bob);
    expect(await times()).toEqual(steps);
    await expect(runNext()).resolves.toBe('sent');
    wait(100);
    await schedules.reschedule(bob);
    expect(await times()).toEqual(steps);
    await expect(runNext()).resolves.toBeUndefined();
    wait(HELD_SPACING_MS);
    await schedules.reschedule(bob);
    expect(await times()).toEqual(steps);
    await expect(runNext()).resolves.toBe('sent');
    await expect(runNext()).resolves.toBeUndefined();
    wait(HELD_SPACING_MS);
    await expect(runNext()).resolves.toBe('sent');
  });

  it('the same change handled right after the first message left keeps the step to it', async () => {
    const { bob, notified, dnd } = await person();
    const { deliver, relay, schedules, runNext } = worker();
    await dnd(FRIDAY + 5 * HOUR);
    const [first, second] = [await notified(), await notified()];
    await deliver(first);
    await deliver(second);
    await dnd(null);
    await relay();
    await expect(runNext()).resolves.toBe('sent');
    // By the clock of the test this is the very moment it left.
    await schedules.reschedule(bob);
    expect((await delivery(second)).sendAfter).toEqual(new Date(FRIDAY + HELD_SPACING_MS));
  });

  it('a held message keeps a step from one that is due and was never held', async () => {
    const { notified, dnd } = await person();
    const { deliver, relay } = worker();
    await deliver(await notified());
    await dnd(FRIDAY + 5 * HOUR);
    const held = await notified();
    await deliver(held);
    wait(100);
    await dnd(null);
    await relay();
    expect((await delivery(held)).sendAfter).toEqual(new Date(FRIDAY + HELD_SPACING_MS));
  });

  it('later working hours and another zone move the held job', async () => {
    const { notified, hours, zone } = await person();
    const { deliver, relay, runNext } = worker();
    await hours({ ...WEEKDAYS, start: '12:00' });
    const id = await notified();
    await deliver(id);
    expect((await delivery(id)).sendAfter).toEqual(new Date(FRIDAY + 2 * HOUR));

    await hours({ ...WEEKDAYS, start: '14:00' });
    await relay();
    wait(3 * HOUR);
    await expect(runNext()).resolves.toBeUndefined();

    // 14:00 in Lagos is 13:00 in UTC, all year: now.
    await zone('Africa/Lagos');
    await relay();
    await expect(runNext()).resolves.toBe('sent');
  });

  it('a job that wakes in a new "do not disturb" sleeps again and keeps its tries', async () => {
    const { notified, dnd } = await person();
    const { deliver, relay, runNext } = worker();
    const id = await notified();
    await deliver(id);
    // Not relayed yet: the send step finds it by itself.
    await dnd(FRIDAY + 30 * HOUR);
    await expect(runNext()).resolves.toBe('asleep');
    expect(await jobState(id)).toBe('delayed');
    expect((await sends.getJob(telegramJobId(id)))?.attemptsMade).toBe(0);
    await relay();

    wait(30 * HOUR);
    answer = () => Promise.resolve({ ok: false, error_code: 401, description: 'Unauthorized' });
    await expect(runNext()).resolves.toBe('failed');
    await dnd(FRIDAY + 60 * HOUR);
    await relay();
    wait(MINUTE);
    await expect(runNext()).resolves.toBe('asleep');
    expect((await sends.getJob(telegramJobId(id)))?.attemptsMade).toBe(1);
    answer = () => Promise.resolve({ ok: true, result: {} });
    wait(30 * HOUR);
    await expect(runNext()).resolves.toBe('sent');
    expect(calls).toHaveLength(2);
  });

  it.each<[string, (bob: Awaited<ReturnType<typeof person>>) => Promise<unknown>]>([
    ['"do not disturb"', ({ dnd }) => dnd(FRIDAY + HOUR)],
    ['working hours', ({ hours }) => hours({ ...WEEKDAYS, start: '11:00' })],
    [
      'a zone where it is night',
      async ({ zone }) => {
        await zone('America/Chicago');
      },
    ],
  ])('%s switched on right before the claim keeps the message in', async (_name, change) => {
    const bob = await person();
    const { deliver, messages, runNext } = worker();
    await bob.hours(WEEKDAYS);
    const id = await bob.notified();
    await deliver(id);
    const compose = messages.compose.bind(messages);
    vi.spyOn(messages, 'compose').mockImplementationOnce(async (notificationId) => {
      const message = await compose(notificationId);
      await change(bob);
      return message;
    });
    await expect(runNext()).resolves.toBe('asleep');
    expect(calls).toEqual([]);
    expect(await delivery(id)).toMatchObject({ state: 'PENDING', skipReason: null });
    expect(await jobState(id)).toBe('delayed');
  });

  it('"do not disturb" cleared between the read of the deliver step and its add sends at once', async () => {
    const { notified, dnd } = await person();
    const { deliver, deliveries, relay, runNext } = worker();
    await dnd(FRIDAY + 5 * HOUR);
    const id = await notified();
    const open = deliveries.open.bind(deliveries);
    vi.spyOn(deliveries, 'open').mockImplementationOnce(async (...args) => {
      // The change and its reschedule are over before there is a row to move.
      await dnd(null);
      await relay();
      return open(...args);
    });
    await deliver(id);
    await expect(runNext()).resolves.toBe('sent');
  });

  it.each([
    ['of hours', 5 * HOUR],
    // Shorter than a pause between two tries.
    ['of seconds', 30_000],
  ])(
    '"do not disturb" %s cleared while the send step puts its job to sleep sends at once',
    async (_name, length) => {
      const { notified, dnd } = await person();
      const { deliver, deliveries, relay, runNext } = worker();
      const id = await notified();
      await deliver(id);
      await dnd(FRIDAY + length);
      const hold = deliveries.hold.bind(deliveries);
      vi.spyOn(deliveries, 'hold').mockImplementationOnce(async (...args) => {
        const until = await hold(...args);
        // The job is active: this cannot move it.
        await dnd(null);
        await relay();
        return until;
      });
      await expect(runNext()).resolves.toBe('asleep');
      await expect(runNext()).resolves.toBe('sent');
    },
  );

  it('a job that got a later place while it was put to sleep sleeps until that one', async () => {
    const { bob, notified, dnd } = await person();
    const { deliver, deliveries, schedules, runNext } = worker();
    const [older, id] = [await notified(), await notified()];
    await deliver(id);
    await dnd(FRIDAY + HOUR);
    const hold = deliveries.hold.bind(deliveries);
    vi.spyOn(deliveries, 'hold').mockImplementationOnce(async (...args) => {
      const until = await hold(...args);
      // An older one comes, and the change is handled: it goes first. This job is active still.
      await deliver(older);
      await schedules.reschedule(bob);
      return until;
    });
    await expect(runNext()).resolves.toBe('asleep');
    expect((await delivery(id)).sendAfter).toEqual(new Date(FRIDAY + HOUR + HELD_SPACING_MS));
    expect((await sends.getJob(telegramJobId(id)))?.delay).toBe(HOUR + HELD_SPACING_MS);
    expect((await sends.getJob(telegramJobId(older)))?.delay).toBe(HOUR);
  });

  it('"do not disturb" cleared at that moment sends soon, also when the second look fails', async () => {
    const { notified, dnd } = await person();
    const { deliver, deliveries, relay, runNext } = worker();
    const id = await notified();
    await deliver(id);
    await dnd(FRIDAY + 5 * HOUR);
    const hold = deliveries.hold.bind(deliveries);
    vi.spyOn(deliveries, 'hold').mockImplementationOnce(async (...args) => {
      const until = await hold(...args);
      await dnd(null);
      await relay();
      vi.spyOn(deliveries, 'find').mockRejectedValueOnce(new Error('no database'));
      return until;
    });
    await expect(runNext()).resolves.toBe('asleep');
    await expect(runNext()).resolves.toBeUndefined();
    // There is no event left: only what the send step asked for.
    expect(await relay()).toBe(0);
    await expect(runNext()).resolves.toBe('sent');
  });

  it('two reschedules at once leave one job, and the newest settings win', async () => {
    const { bob, notified, dnd } = await person();
    const { deliver, deliveries, schedules, runNext } = worker();
    await dnd(FRIDAY + 5 * HOUR);
    const id = await notified();
    await deliver(id);
    const moveHeld = deliveries.moveHeld.bind(deliveries);
    // The first one read the old settings, and moves the job after the second one is done.
    vi.spyOn(deliveries, 'moveHeld').mockImplementationOnce(async (...args) => {
      const rows = await moveHeld(...args);
      await dnd(null);
      await schedules.reschedule(bob);
      return rows;
    });
    await schedules.reschedule(bob);
    expect(await sends.getJobCountByTypes('waiting', 'delayed')).toBe(1);
    await expect(runNext()).resolves.toBe('sent');
    await expect(runNext()).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('a reschedule touches neither what is over, nor other people, nor a job between two tries', async () => {
    const [bob, eve] = [await person(), await person(CHAT + 1n)];
    const { deliver, schedules, runNext } = worker();
    await schedules.reschedule(bob.bob);
    await schedules.reschedule(randomUUID());
    expect(await sends.getJobCountByTypes('waiting', 'delayed')).toBe(0);

    await eve.dnd(FRIDAY + HOUR);
    const [held, sent, refused] = [
      await eve.notified(),
      await bob.notified(),
      await bob.notified(),
    ];
    await deliver(held);
    await deliver(sent);
    await expect(runNext()).resolves.toBe('sent');
    answer = () => Promise.resolve({ ok: false, error_code: 401, description: 'Unauthorized' });
    await deliver(refused);
    await expect(runNext()).resolves.toBe('failed');

    await schedules.reschedule(bob.bob);
    expect(await delivery(sent)).toMatchObject({ state: 'SENT' });
    expect(await jobState(sent)).toBe('unknown');
    expect((await delivery(held)).sendAfter).toEqual(new Date(FRIDAY + HOUR));
    expect((await sends.getJob(telegramJobId(refused)))?.delay).toBe(5_000);
    await expect(runNext()).resolves.toBeUndefined();
  });

  it('a reschedule leaves a row that is over as it is, also one with a time to come', async () => {
    const { notified, dnd } = await person();
    const { deliver, deliveries, relay } = worker();
    await dnd(FRIDAY + 5 * HOUR);
    const id = await notified();
    await deliver(id);
    await deliveries.skip(id, 'read');
    await sends.remove(telegramJobId(id));
    await dnd(null);
    await relay();
    expect(await delivery(id)).toEqual({
      state: 'SKIPPED',
      skipReason: 'read',
      sendAfter: new Date(FRIDAY + 5 * HOUR),
    });
    expect(await jobState(id)).toBe('unknown');
  });

  it('a setting saved again with the same value writes no event', async () => {
    const { bob, dnd, hours, zone } = await person();
    const events = () => stand.prisma.outbox.count({ where: { type: 'quiet_time.changed' } });
    await dnd(null);
    await hours(null);
    await zone('UTC');
    expect(await events()).toBe(0);
    for (let n = 0; n < 2; n += 1) {
      await dnd(FRIDAY + HOUR);
      await hours(WEEKDAYS);
      await expect(zone('Asia/Tokyo')).resolves.toMatchObject({ id: bob, tz: 'Asia/Tokyo' });
    }
    expect(await events()).toBe(3);
    await dnd(null);
    await hours(null);
    await zone('UTC');
    expect(await events()).toBe(6);
  });

  it('working hours stored as a JSON null hold nothing and can be claimed', async () => {
    const { bob, notified } = await person();
    const { deliver, runNext } = worker();
    await stand.prisma.$executeRaw`UPDATE users SET work_hours = 'null' WHERE id = ${bob}::uuid`;
    await deliver(await notified());
    await expect(runNext()).resolves.toBe('sent');
  });

  it('a setting that was not saved writes no event', async () => {
    const { hours, zone } = settings(randomUUID());
    await expect(hours(null)).rejects.toThrow();
    await expect(zone('UTC')).rejects.toThrow();
    expect(await stand.prisma.outbox.count()).toBe(0);
  });
});

describe('lost jobs in quiet time (UL-358)', () => {
  it('a held row whose job Redis lost gets it back with the change of settings', async () => {
    const { notified, dnd } = await person();
    const { deliver, relay, sweep, runNext } = worker();
    await dnd(FRIDAY + 5 * HOUR);
    const id = await notified();
    await deliver(id);
    await sends.remove(telegramJobId(id));
    await sweep();
    expect(await jobState(id)).toBe('unknown');
    await dnd(null);
    await relay();
    await expect(runNext()).resolves.toBe('sent');
  });

  it('the sweep wakes a job that a dead worker left asleep, and finds a lost one', async () => {
    // The sweep goes by the clock of the database.
    vi.setSystemTime(vi.getRealSystemTime());
    const { bob, notified, dnd } = await person();
    const { deliver, deliveries, sweep, runNext } = worker();
    await dnd(Date.now() + 48 * HOUR);
    const [asleep, lost] = [await notified(), await notified()];
    for (const id of [asleep, lost]) await deliver(id);
    await sends.remove(telegramJobId(lost));
    // The person switched it off; the worker died between the rows and their jobs.
    await dnd(null);
    await deliveries.moveHeld(bob, new Date(Date.now() - 5 * MINUTE), new Date());
    await expect(runNext()).resolves.toBeUndefined();

    await sweep();
    await expect(runNext()).resolves.toBe('sent');
    await expect(runNext()).resolves.toBe('sent');
    expect(calls).toHaveLength(2);
  });
});
