// UL-356: a notification becomes at most one Telegram message, on a real Postgres and Redis with
// Telegram faked by a grammY transformer (test/no-telegram.setup.ts makes a real call impossible). What
// a closed channel says never reaches the fake; a run that is repeated, raced or cut off never sends
// twice; whoever may not see the source any more gets nothing. Run with `pnpm test:integration`.
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { type Job, Queue, RateLimitError } from 'bullmq';
import { HttpError } from 'grammy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import { INSTANCE_ID } from '../../src/core/instance/instance-id.provider.js';
import { OutboxRepository } from '../../src/core/outbox/outbox.repository.js';
import { OutboxService } from '../../src/core/outbox/outbox.service.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import type { ChannelType } from '../../src/generated/prisma/enums.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { DeliveryScheduleService } from '../../src/modules/notifications/delivery/delivery-schedule.service.js';
import {
  LONGEST_BACKOFF_MS,
  type QuietSettings,
  telegramJobId,
  telegramJobOptions,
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
import { NotificationLevelRepository } from '../../src/modules/notifications/notification-level.repository.js';
import {
  NotificationService,
  type NotifyInput,
} from '../../src/modules/notifications/notification.service.js';
import { NotificationsRepository } from '../../src/modules/notifications/notifications.repository.js';
import { TelegramLinkRepository } from '../../src/modules/telegram/telegram-link.repository.js';
import { TelegramLinkService } from '../../src/modules/telegram/telegram-link.service.js';
import { TelegramSender } from '../../src/modules/telegram/telegram-sender.js';
import { WorkerModule } from '../../src/worker.module.js';
import { postMessage } from './support/http.js';
import { useStand } from './support/stand.js';
import { caseTimeout, waitFor } from './support/wait.js';

// Test-only values in BotFather's and `openssl rand -hex 32`'s shape; no real bot.
vi.hoisted(() => {
  process.env.TELEGRAM_BOT_TOKEN = `848484:${'int-fake-telegram-token'.padEnd(35, 'd')}`;
  process.env.TELEGRAM_WEBHOOK_SECRET = 'int-fake-telegram-webhook-secret-0123456789abcdef';
});

const stand = useStand({ instances: ['test-api-1'], realtime: false });

const ANN = DEFAULT_AUTHOR_ID;
const CHAT = 777_000_356n;
const SECRET = 'the launch code is 4711';
const HOUR_MS = 60 * 60_000;
/** Bob's settings: no quiet time (test/integration/telegram-quiet-time.int-spec.ts has it). */
const ALWAYS: QuietSettings = { dndUntil: null, tz: 'UTC', workHours: null };
const MINUTE_MS = 60_000;

const accepted = () => Promise.resolve({ ok: true, result: {} });
const refused = () => Promise.resolve({ ok: false, error_code: 401, description: 'Unauthorized' });
const failing = (code?: string) => () =>
  Promise.reject(
    new HttpError('Network request failed!', Object.assign(new Error('socket'), { code })),
  );

interface SentMessage {
  chat_id: string;
  text: string;
}

/** Everything the fake Telegram was asked for, of every worker of the test. */
const calls: SentMessage[] = [];
let answer: () => Promise<unknown> = accepted;
let sends: Queue<TelegramSendJob>;
const workers: TestingModule[] = [];

beforeEach(() => {
  calls.length = 0;
  answer = accepted;
  sends = new Queue(QUEUES.telegramSend, { connection: { url: process.env.REDIS_URL! } });
});

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.close();
  await sends.close();
});

function standIn(sender: TelegramSender): void {
  if (sender.api === undefined) throw new Error('TELEGRAM_* did not reach the sender: no bot');
  sender.api.config.use((_previous, _method, payload) => {
    calls.push(payload as unknown as SentMessage);
    return answer() as never;
  });
}

/** The parts of a worker, run by hand: `deliver` an event, `send` a job, `sweep`. */
function worker() {
  const prisma = stand.prisma as unknown as PrismaService;
  const app = stand.apps[0]!;
  const config = app.get(ConfigService);
  const sender = new TelegramSender(config);
  standIn(sender);
  const deliveries = new NotificationDeliveryRepository(prisma);
  const messages = new TelegramMessageService(deliveries, app.get(AccessService), config);
  const schedules = new DeliveryScheduleService(deliveries, sends, {} as Queue);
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
    pause: () => Promise.resolve(),
  } as unknown as TelegramPace;
  const links = new TelegramLinkService(new TelegramLinkRepository(prisma));
  const send = new TelegramSendProcessor(deliveries, messages, sender, schedules, pace, links);
  return {
    messages,
    deliveries,
    deliver: (notificationId: string) =>
      deliver.process({ name: 'created', data: { notificationId } } as unknown as Job),
    sweep: () => deliver.process({ name: 'sweep' } as unknown as Job),
    send: (notificationId: string, attemptsMade = 0) =>
      send.process({
        id: telegramJobId(notificationId),
        data: { notificationId },
        attemptsMade,
        opts: telegramJobOptions(notificationId),
      } as unknown as Job<TelegramSendJob, TelegramSendResult>),
  };
}

function notifier(): NotificationService {
  const prisma = stand.prisma as unknown as PrismaService;
  return new NotificationService(
    new NotificationsRepository(prisma),
    new NotificationLevelRepository(prisma),
    new OutboxService(new OutboxRepository(prisma)),
  );
}

/** The ids in the `notification.created` events, oldest first. */
async function announced(): Promise<string[]> {
  const rows = await stand.prisma.outbox.findMany({
    where: { type: 'notification.created' },
    orderBy: { id: 'asc' },
  });
  return rows.map(({ payload }) => (payload as { notificationId: string }).notificationId);
}

/** Notifies and returns the id of the one new notification, as its event carries it. */
async function notify(input: NotifyInput): Promise<string> {
  const before = (await announced()).length;
  await expect(notifier().notify(input)).resolves.toBe('created');
  const ids = await announced();
  expect(ids).toHaveLength(before + 1);
  return ids.at(-1)!;
}

const delivery = (notificationId: string) =>
  stand.prisma.notificationDelivery.findUnique({
    where: { notificationId_channel: { notificationId, channel: 'TELEGRAM' } },
    select: { state: true, skipReason: true },
  });

/** Bob with a linked chat, in a project with a channel of every kind that Ann and Bob read. */
async function team() {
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
  const slug = `ul356-${unique}`;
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
  const workspaceId = workspace.id;
  const project = workspace.projects[0]!;

  const channel = async (type: ChannelType) => {
    const named = type === 'PUBLIC' || type === 'PRIVATE';
    const { id } = await stand.prisma.channel.create({
      data: {
        type,
        name: named ? type.toLowerCase() : null,
        createdById: ANN,
        workspaceId,
        projectId: named ? project.id : null,
        members: { create: [ANN, bob].map((userId) => ({ userId, role: 'MEMBER' as const })) },
      },
      select: { id: true },
    });
    return id;
  };

  /** A message of Ann that mentions Bob, with its notification. */
  const mentioned = async (type: ChannelType, body = `<@${bob}> ${SECRET}`) => {
    const channelId = await channel(type);
    const message = await stand.prisma.message.create({
      data: {
        channelId,
        seq: 1n,
        authorId: ANN,
        clientMsgId: randomUUID(),
        body,
        bodyText: body,
        mentions: { create: { userId: bob, channelId, seq: 1n, kind: 'USER' } },
      },
      select: { id: true },
    });
    const id = await notify({
      userId: bob,
      actorId: ANN,
      workspaceId,
      type: 'mention',
      entityType: 'MESSAGE',
      entityId: message.id,
      payload: { channelId, messageId: message.id, parentId: null, authorId: ANN, kind: 'USER' },
      dedupeKey: `mention:${message.id}`,
      channelId,
    });
    return { id, channelId, messageId: message.id };
  };

  const task = async (data: { blockedReason?: string; dueAt?: Date } = {}) => {
    const { id } = await stand.prisma.task.create({
      data: {
        projectId: project.id,
        number: 1,
        title: 'Ship it',
        authorId: ANN,
        assigneeId: bob,
        columnId: project.boardColumns.find(({ category }) => category === 'TODO')!.id,
        position: 'a0',
        ...data,
      },
      select: { id: true },
    });
    return id;
  };

  const aboutTask = (
    type: 'task_assigned' | 'task_blocked' | 'task_due_soon',
    entityId: string,
    payload: { dueAt?: string } = {},
  ) =>
    notify({
      userId: bob,
      actorId: type === 'task_due_soon' ? null : ANN,
      workspaceId,
      type,
      entityType: 'TASK',
      entityId,
      payload,
      dedupeKey: `${type}:${entityId}`,
    });

  const standup = async (localDate = new Date().toISOString().slice(0, 10)) => {
    const run = await stand.prisma.standupRun.create({
      data: {
        localDate,
        questions: ['What is new?'],
        config: {
          create: {
            projectId: project.id,
            channelId: await channel('PUBLIC'),
            questions: ['What is new?'],
            localTime: '10:00',
            days: [1],
            tz: 'UTC',
          },
        },
      },
      select: { id: true, configId: true },
    });
    const id = await notify({
      userId: bob,
      actorId: null,
      workspaceId,
      type: 'standup_reminder',
      entityType: 'STANDUP_RUN',
      entityId: run.id,
      payload: { runId: run.id },
      dedupeKey: `remind:${run.configId}:${localDate}:${bob}`,
    });
    return { id, localDate };
  };

  return { bob, slug, workspaceId, project, mentioned, task, aboutTask, standup };
}

/** Moves a delivery into the past, as if the worker had been away since. */
async function age(notificationId: string, ms: number, state?: 'SENDING'): Promise<void> {
  const at = new Date(Date.now() - ms);
  await stand.prisma.notificationDelivery.update({
    where: { notificationId_channel: { notificationId, channel: 'TELEGRAM' } },
    data: { sendAfter: at, updatedAt: at, ...(state && { state }) },
  });
}

describe('what a Telegram message says (UL-356)', () => {
  it.each(['PRIVATE', 'DM', 'GROUP'] as const)(
    'the body of a %s message never reaches the fake, nor its author',
    async (type) => {
      const { mentioned, slug } = await team();
      const { id, channelId, messageId } = await mentioned(type);
      const { deliver, send } = worker();
      await deliver(id);
      await expect(send(id)).resolves.toBe('sent');

      expect(calls).toHaveLength(1);
      const what = type === 'PRIVATE' ? '#private' : 'a direct message';
      expect(calls[0]?.text).toBe(
        `New mention in ${what}\n` +
          `http://localhost:3000/workspaces/${slug}/channels/${channelId}?message=${messageId}`,
      );
      for (const call of calls) {
        expect(JSON.stringify(call)).not.toContain(SECRET);
        expect(JSON.stringify(call)).not.toContain('test-user');
      }
    },
  );

  it('a public mention has the author and the text, with names for the people in it', async () => {
    const { mentioned } = await team();
    const { id } = await mentioned('PUBLIC');
    const { deliver, send } = worker();
    await deliver(id);
    await send(id);
    expect(calls[0]).toMatchObject({ chat_id: CHAT.toString() });
    expect(calls[0]?.text.split('\n').slice(0, 2)).toEqual([
      'test-user mentioned you in #public',
      `@bob ${SECRET}`,
    ]);
  });

  it('a channel made private after the mention gives the private text', async () => {
    const { mentioned } = await team();
    const { id, channelId } = await mentioned('PUBLIC');
    const { deliver, send } = worker();
    await deliver(id);
    await stand.prisma.channel.update({ where: { id: channelId }, data: { type: 'PRIVATE' } });
    await expect(send(id)).resolves.toBe('sent');
    expect(calls[0]?.text).toMatch(/^New mention in #public\n/);
    expect(JSON.stringify(calls)).not.toContain(SECRET);
  });

  it('tells of tasks and of the standup, with a link to each', async () => {
    const { task, aboutTask, standup, slug } = await team();
    const dueAt = new Date(Date.now() + HOUR_MS);
    const taskId = await task({ blockedReason: SECRET, dueAt });
    const { deliver, send } = worker();
    const day = await standup();
    const ids = [
      await aboutTask('task_assigned', taskId),
      await aboutTask('task_blocked', taskId),
      await aboutTask('task_due_soon', taskId, { dueAt: dueAt.toISOString() }),
      day.id,
    ];
    for (const id of ids) {
      await deliver(id);
      await expect(send(id)).resolves.toBe('sent');
    }
    const project = `http://localhost:3000/workspaces/${slug}/projects/WEB`;
    const texts = calls.map(({ text }) => text);
    expect(texts[0]).toBe(`test-user assigned you WEB-1: Ship it\n${project}/tasks/WEB-1`);
    expect(texts[1]).toBe(`WEB-1 was blocked: Ship it\n${project}/tasks/WEB-1`);
    expect(texts[2]).toMatch(/^WEB-1 is due .+: Ship it\n/);
    expect(texts[3]).toMatch(/^Time to fill in the standup: WEB, /);
    expect(texts[3]).toContain(`\n${project}/standups/${day.localDate}`);
    // Why a task is blocked stays in the app.
    expect(JSON.stringify(calls)).not.toContain(SECRET);
  });
});

describe('one notification, one message (UL-356)', () => {
  it('the same notification.created job twice sends once', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const { deliver, send } = worker();
    await Promise.all([deliver(id), deliver(id)]);
    expect(await sends.getJobCountByTypes('waiting', 'delayed', 'prioritized')).toBe(1);
    await expect(send(id)).resolves.toBe('sent');

    // Redelivered after the message went: the row is over, so no job comes back.
    await sends.remove(telegramJobId(id));
    await deliver(id);
    expect(await sends.getJobState(telegramJobId(id))).toBe('unknown');
    await expect(send(id)).resolves.toBe('done');
    expect(calls).toHaveLength(1);
    expect(await delivery(id)).toEqual({ state: 'SENT', skipReason: null });
  });

  it('a job retried after a failure sends once more, and after a success never', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const { deliver, send } = worker();
    await deliver(id);
    for (const fault of [refused, failing('ECONNREFUSED')]) {
      answer = fault;
      await expect(send(id)).rejects.toThrow('Telegram did not take the message');
      expect(await delivery(id)).toEqual({ state: 'PENDING', skipReason: null });
    }
    answer = accepted;
    await expect(send(id, 2)).resolves.toBe('sent');
    await expect(send(id, 3)).resolves.toBe('done');
    expect(calls).toHaveLength(3);
  });

  it('the last failed attempt ends FAILED gave_up', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const { deliver, send } = worker();
    await deliver(id);
    answer = refused;
    await expect(send(id, 4)).resolves.toBe('gave_up');
    expect(await delivery(id)).toEqual({ state: 'FAILED', skipReason: 'gave_up' });
    await expect(send(id)).resolves.toBe('done');
    expect(calls).toHaveLength(1);
  });

  it('a timeout is not retried', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const { deliver, send } = worker();
    await deliver(id);
    answer = failing();
    await expect(send(id)).resolves.toBe('unknown_outcome');
    answer = accepted;
    await expect(send(id, 1)).resolves.toBe('done');
    expect(calls).toHaveLength(1);
    expect(await delivery(id)).toEqual({ state: 'FAILED', skipReason: 'unknown_outcome' });
  });

  it('a job found in SENDING is not sent and ends FAILED unknown_outcome', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const { deliver, send, deliveries } = worker();
    await deliver(id);
    expect(await deliveries.claim(id, CHAT, ALWAYS)).toBe(true);
    await expect(send(id)).resolves.toBe('unknown_outcome');
    expect(calls).toEqual([]);
    expect(await delivery(id)).toEqual({ state: 'FAILED', skipReason: 'unknown_outcome' });
    // The worker that made the call was alive after all, and Telegram answered it.
    await deliveries.sent(id);
    expect(await delivery(id)).toEqual({ state: 'SENT', skipReason: null });
  });

  it('a late refusal lets the row be sent, as no other call of it can exist by then', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const [slow, other] = [worker(), worker()];
    await slow.deliver(id);
    let refuse!: (answer: unknown) => void;
    answer = () => new Promise((resolve) => (refuse = resolve));
    const first = slow.send(id);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });

    // While the call is open the row is SENDING, then FAILED: nobody can claim it in either.
    answer = accepted;
    await expect(other.send(id)).resolves.toBe('unknown_outcome');
    await expect(other.send(id)).resolves.toBe('done');
    await age(id, 3 * MINUTE_MS);
    await other.sweep();
    await other.deliver(id);
    expect(await other.deliveries.claim(id, CHAT, ALWAYS)).toBe(false);
    expect(calls).toHaveLength(1);

    refuse(await refused());
    await expect(first).rejects.toThrow('Telegram did not take the message');
    expect(await delivery(id)).toEqual({ state: 'PENDING', skipReason: null });
    await expect(other.send(id)).resolves.toBe('sent');
    // Of the two calls the first delivered nothing. What is over stays over.
    expect(calls).toHaveLength(2);
    await slow.deliveries.putBack(id);
    expect(await delivery(id)).toEqual({ state: 'SENT', skipReason: null });
  });

  it('a refusal opens neither a skipped row nor one that was given up', async () => {
    const { mentioned } = await team();
    const { deliver, deliveries } = worker();
    const { id: skipped } = await mentioned('PUBLIC');
    const { id: gaveUp } = await mentioned('DM');
    for (const id of [skipped, gaveUp]) await deliver(id);
    await deliveries.skip(skipped, 'read');
    await deliveries.claim(gaveUp, CHAT, ALWAYS);
    await deliveries.fail(gaveUp, 'gave_up');
    for (const id of [skipped, gaveUp]) await deliveries.putBack(id);
    expect(await delivery(skipped)).toEqual({ state: 'SKIPPED', skipReason: 'read' });
    expect(await delivery(gaveUp)).toEqual({ state: 'FAILED', skipReason: 'gave_up' });
  });

  it('two workers on one row send once', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const [one, two] = [worker(), worker()];
    await one.deliver(id);
    // Both have the text before either claims.
    let ready = 0;
    let open!: () => void;
    const both = new Promise<void>((resolve) => (open = resolve));
    for (const { messages } of [one, two]) {
      const compose = messages.compose.bind(messages);
      vi.spyOn(messages, 'compose').mockImplementation(async (notificationId) => {
        const message = await compose(notificationId);
        ready += 1;
        if (ready === 2) open();
        await both;
        return message;
      });
    }
    const results = await Promise.all([one.send(id), two.send(id)]);
    expect(results.sort()).toEqual(['done', 'sent']);
    expect(calls).toHaveLength(1);
    expect(await delivery(id)).toEqual({ state: 'SENT', skipReason: null });
  });

  it('a deliver job repeated after a crash before queue.add still sends', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const { deliver, send } = worker();
    const add = vi.spyOn(sends, 'add').mockRejectedValueOnce(new Error('crashed'));
    await expect(deliver(id)).rejects.toThrow('crashed');
    add.mockRestore();
    expect(await sends.getJobState(telegramJobId(id))).toBe('unknown');
    await deliver(id);
    expect(await sends.getJobState(telegramJobId(id))).toBe('waiting');
    await expect(send(id)).resolves.toBe('sent');
    expect(calls).toHaveLength(1);
  });

  it('notify() inside a rolled-back transaction leaves neither row nor outbox event', async () => {
    const { bob, workspaceId } = await team();
    const entityId = randomUUID();
    const input: NotifyInput = {
      userId: bob,
      actorId: ANN,
      workspaceId,
      type: 'task_assigned',
      entityType: 'TASK',
      entityId,
      payload: {},
      dedupeKey: `assign:${entityId}`,
    };
    await expect(
      stand.prisma.$transaction(async (tx) => {
        await expect(notifier().notify(input, undefined, tx)).resolves.toBe('created');
        throw new Error('rolled back on purpose');
      }),
    ).rejects.toThrow('rolled back on purpose');
    expect(await stand.prisma.notification.count()).toBe(0);
    expect(await announced()).toEqual([]);

    // The same without a transaction of the caller, when the event cannot be written.
    const outbox = vi
      .spyOn(OutboxRepository.prototype, 'insert')
      .mockRejectedValueOnce(new Error());
    await expect(notifier().notify(input)).rejects.toThrow();
    outbox.mockRestore();
    expect(await stand.prisma.notification.count()).toBe(0);
    await expect(notifier().notify(input)).resolves.toBe('created');
    await expect(notifier().notify(input)).resolves.toBe('duplicate');
    expect(await announced()).toHaveLength(1);
  });
});

describe('who gets no message (UL-356)', () => {
  type Team = Awaited<ReturnType<typeof team>>;

  /** Delivers, lets `change` happen before the send, and expects a final skip without a call. */
  async function skips(id: string, change: () => Promise<unknown>, reason: string) {
    const { deliver, send } = worker();
    await deliver(id);
    await change();
    await expect(send(id)).resolves.toBe('skipped');
    await expect(send(id)).resolves.toBe('done');
    expect(await delivery(id)).toEqual({ state: 'SKIPPED', skipReason: reason });
    expect(calls).toEqual([]);
  }

  const person: [string, string, (team: Team, id: string) => Promise<unknown>][] = [
    [
      'the notification was read first',
      'read',
      (_team, id) =>
        stand.prisma.notification.update({ where: { id }, data: { readAt: new Date() } }),
    ],
    [
      'the chat was unlinked between deliver and send',
      'not_linked',
      ({ bob }) =>
        stand.prisma.user.update({
          where: { id: bob },
          data: { telegramChatId: null, telegramLinkedAt: null },
        }),
    ],
    [
      'the account was closed',
      'deactivated',
      ({ bob }) =>
        stand.prisma.user.update({ where: { id: bob }, data: { deactivatedAt: new Date() } }),
    ],
    [
      'the person left the workspace',
      'no_access',
      ({ bob }) => stand.prisma.workspaceMember.deleteMany({ where: { userId: bob } }),
    ],
    [
      'the person left the project',
      'no_access',
      ({ bob }) => stand.prisma.projectMember.deleteMany({ where: { userId: bob } }),
    ],
  ];

  it.each(person)('no message about a mention when %s', async (_name, reason, change) => {
    const setup = await team();
    const { id } = await setup.mentioned('PUBLIC');
    await skips(id, () => change(setup, id), reason);
  });

  it.each(person)('no message about a task when %s', async (_name, reason, change) => {
    const setup = await team();
    const id = await setup.aboutTask('task_assigned', await setup.task());
    await skips(id, () => change(setup, id), reason);
  });

  it.each(person)('no message about a standup when %s', async (_name, reason, change) => {
    const setup = await team();
    const { id } = await setup.standup();
    await skips(id, () => change(setup, id), reason);
  });

  it.each(person.slice(0, 3))(
    'no message when, after the text was composed, %s',
    async (_name, reason, change) => {
      const setup = await team();
      const { id } = await setup.mentioned('PUBLIC');
      const { deliver, send, messages } = worker();
      await deliver(id);
      const compose = messages.compose.bind(messages);
      vi.spyOn(messages, 'compose').mockImplementationOnce(async (notificationId) => {
        const message = await compose(notificationId);
        await change(setup, id);
        return message;
      });
      await expect(send(id)).resolves.toBe('skipped');
      expect(calls).toEqual([]);
      expect(await delivery(id)).toEqual({ state: 'SKIPPED', skipReason: reason });
    },
  );

  it('a chat replaced after the text was composed gets the message, the old one does not', async () => {
    const { bob, mentioned } = await team();
    const { id } = await mentioned('PUBLIC');
    const { deliver, send, messages } = worker();
    await deliver(id);
    const compose = messages.compose.bind(messages);
    vi.spyOn(messages, 'compose').mockImplementationOnce(async (notificationId) => {
      const message = await compose(notificationId);
      await stand.prisma.user.update({ where: { id: bob }, data: { telegramChatId: CHAT + 1n } });
      return message;
    });
    await expect(send(id)).resolves.toBe('sent');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.chat_id).toBe((CHAT + 1n).toString());
  });

  it('no message when the person left the private channel', async () => {
    const { bob, mentioned } = await team();
    const { id, channelId } = await mentioned('PRIVATE');
    await skips(
      id,
      () => stand.prisma.channelMember.deleteMany({ where: { userId: bob, channelId } }),
      'no_access',
    );
  });

  it('no message when the message was deleted, or an edit took the mention out', async () => {
    const { mentioned } = await team();
    const deleted = await mentioned('PUBLIC');
    await skips(
      deleted.id,
      () =>
        stand.prisma.message.update({
          where: { id: deleted.messageId },
          data: { deletedAt: new Date(), body: '', bodyText: '' },
        }),
      'source_gone',
    );
    const edited = await mentioned('DM');
    await skips(
      edited.id,
      () => stand.prisma.mention.deleteMany({ where: { messageId: edited.messageId } }),
      'outdated',
    );
  });

  it('no message about a task that is gone, has another assignee or is not blocked now', async () => {
    const { task, aboutTask } = await team();
    const taskId = await task();
    await skips(await aboutTask('task_blocked', taskId), () => Promise.resolve(), 'outdated');
    const assigned = await aboutTask('task_assigned', taskId);
    const set = (assigneeId: string) =>
      stand.prisma.task.update({ where: { id: taskId }, data: { assigneeId } });
    await skips(assigned, () => set(ANN), 'outdated');
    const due = await aboutTask('task_due_soon', taskId, { dueAt: new Date().toISOString() });
    await skips(due, () => stand.prisma.task.delete({ where: { id: taskId } }), 'source_gone');
  });

  it.each(['task_assigned', 'task_blocked', 'task_due_soon'] as const)(
    'no %s message about a task that is done',
    async (type) => {
      const { project, task, aboutTask } = await team();
      const dueAt = new Date(Date.now() + HOUR_MS);
      const taskId = await task({ blockedReason: 'waits', dueAt });
      const id = await aboutTask(type, taskId, { dueAt: dueAt.toISOString() });
      const columnId = project.boardColumns.find(({ category }) => category === 'DONE')!.id;
      await skips(
        id,
        () => stand.prisma.task.update({ where: { id: taskId }, data: { columnId } }),
        'outdated',
      );
    },
  );

  it('no message about a deadline that moved to another day or passed', async () => {
    const { bob, task, aboutTask } = await team();
    const dueAt = new Date(Date.now() + HOUR_MS);
    const taskId = await task({ dueAt });
    const id = await aboutTask('task_due_soon', taskId, { dueAt: dueAt.toISOString() });
    const move = (at: Date) =>
      stand.prisma.task.update({ where: { id: taskId }, data: { dueAt: at } });
    await skips(id, () => move(new Date(dueAt.getTime() + 48 * HOUR_MS)), 'outdated');

    const passed = new Date(Date.now() - 1_000);
    const late = await notify({
      userId: bob,
      actorId: null,
      workspaceId: (await stand.prisma.project.findFirstOrThrow()).workspaceId,
      type: 'task_due_soon',
      entityType: 'TASK',
      entityId: taskId,
      payload: { dueAt: passed.toISOString() },
      dedupeKey: `due:${taskId}:late`,
    });
    await skips(late, () => move(passed), 'outdated');
  });

  it('no message about a standup day that is over', async () => {
    const { standup } = await team();
    const { id } = await standup('2026-01-01');
    await skips(id, () => Promise.resolve(), 'outdated');
  });

  it('thread_replies, a person without a chat and an old notification get no delivery row', async () => {
    const { bob, workspaceId, mentioned } = await team();
    const { deliver } = worker();
    const { id: old, messageId } = await mentioned('PUBLIC');
    await stand.prisma.notification.update({
      where: { id: old },
      data: { createdAt: new Date(Date.now() - 25 * HOUR_MS) },
    });
    await deliver(old);
    const digest = await notify({
      userId: bob,
      actorId: null,
      workspaceId,
      type: 'thread_replies',
      entityType: 'MESSAGE',
      entityId: messageId,
      payload: {},
      dedupeKey: `thread:${messageId}`,
    });
    await deliver(digest);
    const { id: unlinked } = await mentioned('DM');
    await stand.prisma.user.update({
      where: { id: bob },
      data: { telegramChatId: null, telegramLinkedAt: null },
    });
    await deliver(unlinked);

    expect(await stand.prisma.notificationDelivery.count()).toBe(0);
    expect(await sends.getJobCountByTypes('waiting', 'delayed')).toBe(0);
  });

  it('a delivery goes with its notification', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const { deliver, send } = worker();
    await deliver(id);
    await stand.prisma.notification.delete({ where: { id } });
    expect(await delivery(id)).toBeNull();
    await expect(send(id)).resolves.toBe('done');
    expect(calls).toEqual([]);
  });
});

describe('what Telegram answers (UL-357)', () => {
  const answers = (error_code: number, description: string, retry_after?: number) => () =>
    Promise.resolve({
      ok: false,
      error_code,
      description,
      ...(retry_after !== undefined && { parameters: { retry_after } }),
    });
  const blocked = answers(403, 'Forbidden: bot was blocked by the user');
  const link = (id: string) =>
    stand.prisma.user.findUniqueOrThrow({
      where: { id },
      select: { telegramChatId: true, telegramLinkedAt: true },
    });

  it('a blocked bot removes the link, and what waits for the person is skipped', async () => {
    const { bob, mentioned } = await team();
    const [one, two] = [await mentioned('PUBLIC'), await mentioned('DM')];
    const { deliver, send } = worker();
    for (const { id } of [one, two]) await deliver(id);
    answer = blocked;
    await expect(send(one.id)).resolves.toBe('skipped');
    expect(await delivery(one.id)).toEqual({ state: 'SKIPPED', skipReason: 'blocked' });
    expect(await link(bob)).toEqual({ telegramChatId: null, telegramLinkedAt: null });

    await expect(send(one.id, 1)).resolves.toBe('done');
    await expect(send(two.id)).resolves.toBe('skipped');
    expect(await delivery(two.id)).toEqual({ state: 'SKIPPED', skipReason: 'not_linked' });
    expect(calls).toHaveLength(1);
    // A new notification gets no delivery at all.
    const { id: later } = await mentioned('PRIVATE');
    await deliver(later);
    expect(await delivery(later)).toBeNull();
  });

  it('a blocked bot does not undo a link made while the call was open', async () => {
    const { bob, mentioned } = await team();
    const { id } = await mentioned('PUBLIC');
    const { deliver, send } = worker();
    await deliver(id);
    const telegramLinkedAt = new Date(Date.now() + MINUTE_MS);
    answer = async () => {
      await stand.prisma.user.update({ where: { id: bob }, data: { telegramLinkedAt } });
      return blocked();
    };
    await expect(send(id)).resolves.toBe('skipped');
    expect(await delivery(id)).toEqual({ state: 'SKIPPED', skipReason: 'blocked' });
    expect(await link(bob)).toEqual({ telegramChatId: CHAT, telegramLinkedAt });
  });

  it('a message Telegram does not take is not repeated and keeps the link', async () => {
    const { bob, mentioned } = await team();
    const { id } = await mentioned('PUBLIC');
    const { deliver, send } = worker();
    await deliver(id);
    answer = answers(400, 'Bad Request: message is too long');
    await expect(send(id)).resolves.toBe('rejected');
    expect(await delivery(id)).toEqual({ state: 'FAILED', skipReason: 'rejected' });
    await expect(send(id, 1)).resolves.toBe('done');
    expect(calls).toHaveLength(1);
    expect((await link(bob)).telegramChatId).toBe(CHAT);
  });

  it('a 429 puts the row back with its time, also at the last try, and it is sent once', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const { deliver, send, deliveries } = worker();
    await deliver(id);
    const before = await deliveries.find(id);
    answer = answers(429, 'Too Many Requests: retry after 7', 7);
    await expect(send(id, 4)).rejects.toBeInstanceOf(RateLimitError);
    // The age cap counts from the same moment as before.
    expect(await deliveries.find(id)).toEqual(before);
    answer = accepted;
    await expect(send(id, 4)).resolves.toBe('sent');
    expect(calls).toHaveLength(2);
  });

  it('an answer that comes after the row was given up as unknown still counts', async () => {
    const { mentioned } = await team();
    const { deliver, deliveries } = worker();
    for (const [mark, type, state, skipReason] of [
      ['blocked', 'PUBLIC', 'SKIPPED', 'blocked'],
      ['rejected', 'DM', 'FAILED', 'rejected'],
    ] as const) {
      const { id } = await mentioned(type);
      await deliver(id);
      // Not of a row nobody has claimed.
      await deliveries[mark](id);
      expect(await delivery(id)).toEqual({ state: 'PENDING', skipReason: null });
      await deliveries.claim(id, CHAT, ALWAYS);
      await deliveries.fail(id, 'unknown_outcome');
      await deliveries[mark](id);
      expect(await delivery(id)).toEqual({ state, skipReason });
    }
  });

  it('the place in the chat counts the older due messages of the person', async () => {
    const { bob, mentioned } = await team();
    const { deliver, deliveries } = worker();
    const ids: string[] = [];
    for (const type of ['PUBLIC', 'PRIVATE', 'DM', 'GROUP', 'DM'] as const) {
      const { id } = await mentioned(type);
      await deliver(id);
      ids.push(id);
    }
    const now = new Date();
    const at = (ms: number) => new Date(now.getTime() + ms);
    const set = (id: string, sendAfter: Date, userId = bob) =>
      stand.prisma.notificationDelivery.update({
        where: { notificationId_channel: { notificationId: id, channel: 'TELEGRAM' } },
        data: { sendAfter, userId },
      });
    const [a, b, c, d, e] = ids as [string, string, string, string, string];
    await set(a, at(-2_000));
    // The same moment: the id decides.
    await set(b, at(-1_000));
    await set(c, at(-1_000));
    await set(d, at(1_000));
    await set(e, at(-3_000), ANN);
    const place = (id: string, sendAfter: Date) => deliveries.countAhead(id, bob, sendAfter, now);
    await expect(place(a, at(-2_000))).resolves.toBe(0);
    const [first, second] = [b, c].sort() as [string, string];
    await expect(place(first, at(-1_000))).resolves.toBe(1);
    await expect(place(second, at(-1_000))).resolves.toBe(2);
    // One that is held is not in the way, and one that is over neither.
    await expect(place(e, at(5_000))).resolves.toBe(3);
    await deliveries.skip(a, 'read');
    await expect(place(second, at(-1_000))).resolves.toBe(1);
  });
});

describe('the sweep (UL-356)', () => {
  it('re-adds a PENDING row whose job is gone, and it is sent once', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const { deliver, sweep, send } = worker();
    await deliver(id);
    await sends.remove(telegramJobId(id));

    await sweep();
    expect(await sends.getJobState(telegramJobId(id))).toBe('unknown');
    await age(id, 3 * MINUTE_MS);
    await sweep();
    await sweep();
    expect(await sends.getJobCountByTypes('waiting')).toBe(1);
    await expect(send(id)).resolves.toBe('sent');
    await sweep();
    expect(calls).toHaveLength(1);
  });

  it('leaves a job between two tries alone', async () => {
    const { id } = await (await team()).mentioned('PUBLIC');
    const { deliver, sweep } = worker();
    await deliver(id);
    await sends.remove(telegramJobId(id));
    await sends.add(
      'send',
      { notificationId: id },
      { ...telegramJobOptions(id), delay: LONGEST_BACKOFF_MS, priority: 7 },
    );
    await age(id, 3 * MINUTE_MS);
    await sweep();
    expect(await sends.getJobState(telegramJobId(id))).toBe('delayed');
    expect((await sends.getJob(telegramJobId(id)))?.opts.priority).toBe(7);
  });

  it('ends what was interrupted, and what waited for more than a day', async () => {
    const { mentioned } = await team();
    const { deliver, sweep } = worker();
    const { id: healthy } = await mentioned('PUBLIC');
    const { id: interrupted } = await mentioned('PRIVATE');
    const { id: old } = await mentioned('DM');
    for (const id of [healthy, interrupted, old]) await deliver(id);
    await stand.prisma.notificationDelivery.update({
      where: { notificationId_channel: { notificationId: healthy, channel: 'TELEGRAM' } },
      data: { state: 'SENDING' },
    });
    await age(interrupted, 3 * MINUTE_MS, 'SENDING');
    await age(old, 25 * HOUR_MS);

    await sweep();
    expect(await delivery(healthy)).toEqual({ state: 'SENDING', skipReason: null });
    expect(await delivery(interrupted)).toEqual({
      state: 'FAILED',
      skipReason: 'unknown_outcome',
    });
    expect(await delivery(old)).toEqual({ state: 'FAILED', skipReason: 'gave_up' });
    expect(calls).toEqual([]);
  });

  it('reads overdue rows page by page, each once', async () => {
    const { mentioned } = await team();
    const { deliver, deliveries } = worker();
    const ids: string[] = [];
    for (const type of ['PUBLIC', 'PRIVATE', 'DM'] as const) {
      const { id } = await mentioned(type);
      await deliver(id);
      ids.push(id);
    }
    // The same moment for all: the id decides the order.
    const at = new Date(Date.now() - 5 * MINUTE_MS);
    await stand.prisma.notificationDelivery.updateMany({ data: { sendAfter: at } });
    const first = await deliveries.listOverdue(MINUTE_MS, 2);
    const second = await deliveries.listOverdue(MINUTE_MS, 2, first.at(-1));
    expect([...first, ...second].map(({ notificationId }) => notificationId)).toEqual(
      [...ids].sort(),
    );
  });
});

describe('the worker (UL-356)', () => {
  it(
    'a linked user gets one message for a mention, from the send to Telegram',
    async () => {
      const module = await Test.createTestingModule({ imports: [WorkerModule] })
        .overrideProvider(INSTANCE_ID)
        .useValue('test-worker-telegram')
        .compile();
      workers.push(module);
      standIn(module.get(TelegramSender, { strict: false }));
      await module.init();

      const { bob, mentioned } = await team();
      const { channelId } = await mentioned('PRIVATE');
      await waitFor(() => {
        expect(calls).toHaveLength(1);
      });
      // The arranged message took number 1 without the channel's counter.
      await stand.prisma.channel.update({ where: { id: channelId }, data: { lastSeq: 1n } });
      const response = await postMessage(stand.apps[0]!, channelId, `<@${bob}> ${SECRET}`);
      expect(response.status).toBe(201);
      await waitFor(async () => {
        const states = await stand.prisma.notificationDelivery.findMany({
          select: { state: true },
        });
        expect(states).toEqual([{ state: 'SENT' }, { state: 'SENT' }]);
      });
      expect(calls).toHaveLength(2);
      expect(calls[1]?.chat_id).toBe(CHAT.toString());
      expect(calls[1]?.text).toMatch(/^New mention in #private\n/);
      expect(JSON.stringify(calls)).not.toContain(SECRET);
      // A finished job is not kept: it would block its id.
      await waitFor(async () => {
        expect(await sends.getJobCountByTypes('completed', 'failed', 'waiting', 'active')).toBe(0);
      });
    },
    caseTimeout(3),
  );
});
