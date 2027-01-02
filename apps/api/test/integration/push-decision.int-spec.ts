// UL-724: who gets a push for a direct message, and when, with the worker's own processor on real
// Postgres and Redis. Somebody online gets a later job instead of a push, and that job asks
// everything again. The push service is faked. Run with `pnpm test:integration`.
//
// Nothing waits for the 5 s and 90 s delays: a test promotes the delayed job itself.
import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { Test, type TestingModule } from '@nestjs/testing';
import { MessageResponse } from '@app/contracts';
import type { Queue } from 'bullmq';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { INSTANCE_ID } from '../../src/core/instance/instance-id.provider.js';
import { PresenceConnection } from '../../src/core/realtime/presence/presence.connection.js';
import { SettingsService } from '../../src/core/settings/settings.service.js';
import { QUEUES } from '../../src/core/queue/queue-names.js';
import { pushedKey } from '../../src/modules/push/push-marks.js';
import type { PushPayload } from '../../src/modules/push/push-provider.js';
import { PUSH_PROVIDERS } from '../../src/modules/push/push-providers.js';
import { PUSH_ONLINE_DELAY_MS, PushProducer } from '../../src/modules/push/push.producer.js';
import { WorkerModule } from '../../src/worker.module.js';
import { authorization, postMessage } from './support/http.js';
import { NO_RATE_LIMITS, useStand } from './support/stand.js';
import { caseTimeout, WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], rateLimits: NO_RATE_LIMITS });
const workers: TestingModule[] = [];

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.close();
});

/** The worker with a push service that accepts everything; `send` is what it was given. */
async function startWorker() {
  const send = vi
    .fn<(token: string, payload: PushPayload) => Promise<'sent'>>()
    .mockResolvedValue('sent');
  const worker = await Test.createTestingModule({ imports: [WorkerModule] })
    .overrideProvider(INSTANCE_ID)
    .useValue('test-worker-1')
    .overrideProvider(PUSH_PROVIDERS)
    .useValue({ IOS: { platform: 'IOS', send, close: () => Promise.resolve() } })
    .compile();
  workers.push(worker);
  await worker.init();
  const queueOf = (name: string) => worker.get<Queue>(getQueueToken(name), { strict: false });
  const first = queueOf(QUEUES.pushMessage);
  const late = queueOf(QUEUES.pushLate);
  const tokens = () => send.mock.calls.map(([token]) => token).sort();
  return { worker, first, late, send, tokens };
}

type Running = Awaited<ReturnType<typeof startWorker>>;

/** Runs a delayed job now, unless its time has come by itself, and waits for its end. */
async function runNow(queue: Queue, jobId: string): Promise<void> {
  await expect.poll(() => queue.getJob(jobId), WAIT).toBeDefined();
  const job = (await queue.getJob(jobId))!;
  if (await job.isDelayed()) await job.promote();
  await expect.poll(async () => (await queue.getJob(jobId))?.getState(), WAIT).toBe('completed');
}

const firstJob = (messageId: string) => `message-${messageId}`;
const lateJob = (userId: string, messageId: string) => `push-late-${userId}-${messageId}`;

/** A group of Ada, who writes, and Bob and Eve, who have a phone each; its token is their id. */
async function group() {
  const unique = randomUUID().slice(0, 8);
  const create = async (name: string) => {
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
  };
  const ada = await create('ada');
  const bob = await create('bob');
  const eve = await create('eve');
  const members = {
    create: [ada, bob, eve].map((userId) => ({ userId, role: 'MEMBER' as const })),
  };
  const workspace = await stand.prisma.workspace.create({
    data: { name: `ul724-${unique}`, slug: `ul724-${unique}`, members },
    select: { id: true },
  });
  const channel = await stand.prisma.channel.create({
    data: { type: 'GROUP', createdById: ada, workspaceId: workspace.id, members },
    select: { id: true },
  });
  // Another conversation they have read much further: nothing here may be decided by it.
  const other = await stand.prisma.channel.create({
    data: { type: 'GROUP', createdById: ada, workspaceId: workspace.id, members },
    select: { id: true },
  });
  await stand.prisma.channelReadState.createMany({
    data: [bob, eve].map((userId) => ({ userId, channelId: other.id, lastReadSeq: 1_000n })),
  });
  for (const userId of [ada, bob, eve]) {
    const session = await stand.prisma.session.create({
      data: {
        userId,
        client: 'IOS',
        refreshTokenHash: `ul724-${userId}`,
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
      select: { id: true },
    });
    await stand.prisma.pushDevice.create({
      data: { userId, sessionId: session.id, platform: 'IOS', token: userId, appVersion: '1.0.0' },
    });
  }
  return { ada, bob, eve, workspaceId: workspace.id, channelId: channel.id };
}

type Group = Awaited<ReturnType<typeof group>>;

async function write({ channelId, ada }: Group, body = 'hello') {
  const response = await postMessage(stand.apps[0]!, channelId, body, undefined, ada);
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

async function read({ channelId }: Group, userId: string, seq: string) {
  const app = stand.apps[0]!;
  const response = await fetch(`${await app.getUrl()}/api/channels/${channelId}/read`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(app, userId),
    },
    body: JSON.stringify({ seq }),
  });
  expect(response.status).toBe(200);
}

/** Opens a socket of the person, and resolves once the worker sees them online. */
async function comeOnline({ worker }: Running, userId: string) {
  await stand.connect(stand.apps[0]!, 'online', { as: userId });
  const presence = worker.get(PresenceConnection, { strict: false });
  await expect.poll(() => presence.run((store) => store.online([userId])), WAIT).toEqual([userId]);
}

describe('push decisions', () => {
  it(
    'pushes at once to who is offline, and later to who is online and still has not read',
    async () => {
      const people = await group();
      const running = await startWorker();
      await comeOnline(running, people.eve);
      const message = await write(people);

      await runNow(running.first, firstJob(message.id));
      expect(running.tokens()).toEqual([people.bob]);
      const late = await running.late.getJob(lateJob(people.eve, message.id));
      expect(late?.opts).toMatchObject({ delay: PUSH_ONLINE_DELAY_MS, attempts: 1 });
      expect(await running.late.getJob(lateJob(people.bob, message.id))).toBeUndefined();
      // Not where a worker from before UL-724 would find it.
      expect(await running.first.getJob(lateJob(people.eve, message.id))).toBeUndefined();

      await runNow(running.late, lateJob(people.eve, message.id));
      expect(running.tokens()).toEqual([people.bob, people.eve].sort());
      for (const userId of [people.bob, people.eve]) {
        expect(await stand.redis.hGet(pushedKey(userId), people.channelId)).toMatch(/^\d{13}$/);
        expect(await stand.redis.ttl(pushedKey(userId))).toBeGreaterThan(0);
      }
      expect(await stand.redis.exists(pushedKey(people.ada))).toBe(0);
    },
    caseTimeout(6),
  );

  it(
    'pushes nothing when the message is read within the delay',
    async () => {
      const people = await group();
      const running = await startWorker();
      await comeOnline(running, people.eve);
      // On a slow machine the 5 s could be over before Bob has read.
      await running.first.pause();
      const message = await write(people);
      await read(people, people.bob, message.seq);
      await running.first.resume();

      await runNow(running.first, firstJob(message.id));
      await read(people, people.eve, message.seq);
      await runNow(running.late, lateJob(people.eve, message.id));

      expect(running.tokens()).toEqual([]);
      expect(await stand.redis.exists(pushedKey(people.eve))).toBe(0);
    },
    caseTimeout(6),
  );

  it(
    'pushes nothing to who lost the access or the device within the delay',
    async () => {
      const people = await group();
      const running = await startWorker();
      await comeOnline(running, people.bob);
      await comeOnline(running, people.eve);
      const message = await write(people);

      await runNow(running.first, firstJob(message.id));
      // As leaving a workspace does: the row of the group stays.
      await stand.prisma.workspaceMember.deleteMany({
        where: { workspaceId: people.workspaceId, userId: people.bob },
      });
      await stand.prisma.session.updateMany({
        where: { userId: people.eve, client: 'IOS' },
        data: { revokedAt: new Date() },
      });
      await runNow(running.late, lateJob(people.bob, message.id));
      await runNow(running.late, lateJob(people.eve, message.id));

      expect(running.tokens()).toEqual([]);
    },
    caseTimeout(9),
  );

  it(
    'follows "do not disturb", working hours and the level of the conversation',
    async () => {
      const people = await group();
      const running = await startWorker();
      const { bob, eve, channelId } = people;
      const send = async (body?: string) => {
        const before = running.tokens().length;
        const message = await write(people, body);
        await runNow(running.first, firstJob(message.id));
        return running.tokens().length - before;
      };

      await stand.prisma.user.update({
        where: { id: bob },
        data: { dndUntil: new Date(Date.now() + 60 * 60_000) },
      });
      // A working day that is never today, whatever the day of the run.
      const day = new Date().getUTCDay();
      await stand.prisma.user.update({
        where: { id: eve },
        data: {
          tz: 'UTC',
          workHours: { days: [((day + 2) % 7) + 1], start: '09:00', end: '10:00' },
        },
      });
      expect(await send()).toBe(0);

      await stand.prisma.user.updateMany({
        where: { id: bob },
        data: { dndUntil: new Date(Date.now() - 1_000) },
      });
      await stand.prisma.notificationPref.create({
        data: { userId: bob, scopeType: 'CHANNEL', scopeId: channelId, level: 'MENTIONS' },
      });
      expect(await send()).toBe(0);
      expect(await send(`look, <@${bob}>`)).toBe(1);
      expect(await send('all of you, <!here>')).toBe(1);
      // The mentions above are of other messages.
      expect(await send()).toBe(0);

      await stand.prisma.notificationPref.updateMany({
        where: { userId: bob },
        data: { level: 'NONE' },
      });
      expect(await send(`look, <@${bob}>`)).toBe(0);
      expect(running.tokens()).toEqual([bob, bob]);
    },
    caseTimeout(12),
  );

  it(
    'adds a later job once, however often it is asked for',
    async () => {
      const people = await group();
      const running = await startWorker();
      const producer = running.worker.get(PushProducer, { strict: false });
      // The message's own job must not push here: both are offline.
      await running.first.pause();
      const message = await write(people);

      await producer.recipientOnline(message.id, people.eve);
      await producer.recipientOnline(message.id, people.eve);
      await runNow(running.late, lateJob(people.eve, message.id));
      // Also after it ran.
      await producer.recipientOnline(message.id, people.eve);

      expect(running.tokens()).toEqual([people.eve]);
      const state = await (await running.late.getJob(lateJob(people.eve, message.id)))?.getState();
      expect(state).toBe('completed');
    },
    caseTimeout(3),
  );

  it(
    "leaves the text out of the next push once the setting is off, in the reader's language",
    async () => {
      const people = await group();
      const running = await startWorker();
      await stand.prisma.user.update({ where: { id: people.eve }, data: { locale: 'ru' } });
      const key = 'push.include_message_text';
      await stand.prisma.systemSetting.create({ data: { key, value: false } });
      try {
        await running.worker.get(SettingsService, { strict: false }).reload();
        const message = await write(people, 'a secret');
        await runNow(running.first, firstJob(message.id));

        const bodies = running.send.mock.calls.map(([token, { body }]) => [token, body]);
        expect(bodies.sort()).toEqual(
          [
            [people.bob, 'New message'],
            [people.eve, 'Новое сообщение'],
          ].sort(),
        );
      } finally {
        await stand.prisma.systemSetting.delete({ where: { key } });
      }
    },
    caseTimeout(3),
  );
});
