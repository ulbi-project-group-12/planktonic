// UL-201: a scheduled message is sent by the worker at its time, through the regular send path, and
// reaches the channel's readers as an ordinary `message:new` (the worker publishes to the `rt:relay`
// channel, UL-259, and the api replica checks it against the contract and delivers it). A second run of the job adds nothing, and a send the
// author may no longer make fails visibly. The api app and a WorkerModule context run in this
// process on the stand's Postgres and Redis, as the two containers do.
// Run with `pnpm test:integration`.
import { randomUUIDv7 } from 'node:crypto';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Job } from 'bullmq';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GetScheduledMessagesResponse,
  MESSAGE_NEW_EVENT,
  MessageNewEvent,
  SCHEDULED_MESSAGES_CHANGED_EVENT,
  ScheduledMessageResponse,
} from '@app/contracts';
import { INSTANCE_ID } from '../../src/core/instance/instance-id.provider.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import type {
  ScheduledJobResult,
  SendScheduledJob,
} from '../../src/modules/scheduled-messages/scheduled-message-queue.js';
import { ScheduledMessagesProcessor } from '../../src/modules/scheduled-messages/scheduled-messages.processor.js';
import { WorkerModule } from '../../src/worker.module.js';
import { recordEvents, waitForEvent } from './support/events.js';
import { authorization, createChannel } from './support/http.js';
import { useStand } from './support/stand.js';

const stand = useStand({ instances: ['test-api-1'] });
const workers: TestingModule[] = [];

async function startWorker(): Promise<TestingModule> {
  const moduleRef = await Test.createTestingModule({ imports: [WorkerModule] })
    .overrideProvider(INSTANCE_ID)
    .useValue('test-worker-1')
    .compile();
  workers.push(moduleRef);
  await moduleRef.init();
  return moduleRef;
}

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.close();
});

async function request(
  method: string,
  path: string,
  body?: unknown,
  userId?: string,
): Promise<Response> {
  const api = stand.apps[0]!;
  return fetch(`${await api.getUrl()}/api${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(api, userId),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function schedule(channelId: string, inMs: number): Promise<ScheduledMessageResponse> {
  const response = await request('POST', `/channels/${channelId}/scheduled-messages`, {
    clientMsgId: randomUUIDv7(),
    body: 'good morning',
    sendAt: new Date(Date.now() + inMs).toISOString(),
  });
  expect(response.status).toBe(201);
  return ScheduledMessageResponse.parse(await response.json());
}

async function listScheduled(channelId: string): Promise<ScheduledMessageResponse[]> {
  const response = await request('GET', `/scheduled-messages?channelId=${channelId}`);
  expect(response.status).toBe(200);
  return GetScheduledMessagesResponse.parse(await response.json()).scheduledMessages;
}

function messagesOf(channelId: string) {
  return stand.prisma.message.findMany({ where: { channelId } });
}

describe('scheduled messages', () => {
  it('lists it to its author until the worker sends it as an ordinary message', async () => {
    const channelId = await createChannel(stand.prisma);
    const reader = await stand.connect(stand.apps[0]!, 'reader');
    const scheduled = await schedule(channelId, 1_500);

    expect(await listScheduled(channelId)).toEqual([scheduled]);
    expect(await messagesOf(channelId)).toHaveLength(0);

    const arrived = waitForEvent(reader, MESSAGE_NEW_EVENT, {
      parse: (payload) => MessageNewEvent.parse(payload),
      timeoutMs: 10_000,
    });
    await startWorker();
    const { message } = await arrived;

    expect(message).toMatchObject({
      channelId,
      authorId: DEFAULT_AUTHOR_ID,
      clientMsgId: scheduled.clientMsgId,
      body: 'good morning',
      seq: '1',
    });
    // Marked sent right after the emit.
    await expect.poll(() => listScheduled(channelId), { timeout: 5_000 }).toEqual([]);
  });

  it('adds nothing when the job runs again, even after the sent mark was lost', async () => {
    const channelId = await createChannel(stand.prisma);
    const scheduled = await schedule(channelId, 1_000);
    const worker = await startWorker();
    await expect
      .poll(() => stand.prisma.scheduledMessage.findUnique({ where: { id: scheduled.id } }), {
        timeout: 10_000,
      })
      .toMatchObject({ status: 'SENT' });

    const processor = worker.get(ScheduledMessagesProcessor);
    const job = {
      name: 'send',
      data: { scheduledMessageId: scheduled.id, version: 1 },
      opts: { attempts: 5 },
      attemptsMade: 0,
    } as unknown as Job<SendScheduledJob, ScheduledJobResult>;

    // The same job again: the claim finds it sent.
    await expect(processor.process(job)).resolves.toEqual({ outcome: 'skipped' });
    // A run that died between the send and the mark: claimable again, yet the key finds the message.
    await stand.prisma.scheduledMessage.update({
      where: { id: scheduled.id },
      data: { status: 'PENDING', messageId: null },
    });
    await expect(processor.process(job)).resolves.toMatchObject({ outcome: 'sent' });

    expect(await messagesOf(channelId)).toHaveLength(1);
  });

  it('fails visibly when the channel was archived before the time', async () => {
    const channelId = await createChannel(stand.prisma);
    const author = await stand.connect(stand.apps[0]!, 'author');
    // One notice for the scheduling itself, one for the failed send.
    const notices = recordEvents(author, SCHEDULED_MESSAGES_CHANGED_EVENT);
    const scheduled = await schedule(channelId, 1_000);
    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date() },
    });

    await startWorker();
    await expect
      .poll(() => listScheduled(channelId), { timeout: 10_000 })
      .toEqual([{ ...scheduled, status: 'failed', failureCode: 'message.send_forbidden' }]);
    await notices.waitForCount(2);
    expect(notices.events).toEqual([{ channelId }, { channelId }]);
    expect(await messagesOf(channelId)).toHaveLength(0);
  });

  it('sends now, and refuses a time in the past', async () => {
    const channelId = await createChannel(stand.prisma);
    const scheduled = await schedule(channelId, 60 * 60 * 1000);

    const sent = await request('POST', `/scheduled-messages/${scheduled.id}/send`);
    expect(sent.status).toBe(201);
    expect(await sent.json()).toMatchObject({ clientMsgId: scheduled.clientMsgId, seq: '1' });
    expect(await listScheduled(channelId)).toEqual([]);

    const past = await request('POST', `/channels/${channelId}/scheduled-messages`, {
      clientMsgId: randomUUIDv7(),
      body: 'too late',
      sendAt: new Date(Date.now() - 1_000).toISOString(),
    });
    expect(past.status).toBe(400);
    expect(await past.json()).toMatchObject({ code: 'scheduled_message.send_at_invalid' });
  });

  it("answers 404 to another user's edit, delete and send of it, and leaves it alone", async () => {
    const channelId = await createChannel(stand.prisma);
    const scheduled = await schedule(channelId, 60 * 60 * 1000);
    const stranger = await stand.prisma.user.create({
      data: {
        emailVerifiedAt: new Date(),
        name: 'stranger',
        email: 'stranger@users.invalid',
        passwordHash: '!',
      },
      select: { id: true },
    });
    const path = `/scheduled-messages/${scheduled.id}`;

    const attempts = [
      await request('PATCH', path, { body: 'hijacked' }, stranger.id),
      await request('DELETE', path, undefined, stranger.id),
      await request('POST', `${path}/send`, undefined, stranger.id),
    ];
    for (const response of attempts) {
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ code: 'scheduled_message.not_found' });
    }

    expect(await listScheduled(channelId)).toEqual([scheduled]);
    expect(await messagesOf(channelId)).toHaveLength(0);
  });
});
