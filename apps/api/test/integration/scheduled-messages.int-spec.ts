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
import {
  type ScheduledJobResult,
  ScheduledMessageQueue,
  type SendScheduledJob,
} from '../../src/modules/scheduled-messages/scheduled-message-queue.js';
import { ScheduledMessageSender } from '../../src/modules/scheduled-messages/scheduled-message-sender.js';
import {
  ScheduledMessagesProcessor,
  STALE_SENDING_MS,
} from '../../src/modules/scheduled-messages/scheduled-messages.processor.js';
import {
  type ScheduledMessageRow,
  ScheduledMessagesRepository,
} from '../../src/modules/scheduled-messages/scheduled-messages.repository.js';
import { WorkerModule } from '../../src/worker.module.js';
import { recordEvents, waitForEvent } from './support/events.js';
import { authorization, createChannel } from './support/http.js';
import { waitingOn } from './support/locks.js';
import { useStand } from './support/stand.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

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

async function schedule(
  channelId: string,
  inMs: number,
  body = 'good morning',
): Promise<ScheduledMessageResponse> {
  const response = await request('POST', `/channels/${channelId}/scheduled-messages`, {
    clientMsgId: randomUUIDv7(),
    body,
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

    // The same job again: its own version is sent already.
    const { messageId } = await stand.prisma.scheduledMessage.findUniqueOrThrow({
      where: { id: scheduled.id },
    });
    await expect(processor.process(job)).resolves.toEqual({ outcome: 'sent', messageId });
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

// UL-590: a sender that froze past the sweep's release holds a claim that is not its own any more. No
// worker runs here: the api's own sender is called by hand, so each step happens when the spec says.
describe('a scheduled message whose sender lost its claim (UL-590)', () => {
  const HOUR_MS = 60 * 60 * 1000;
  const sending = { enforceLateness: true };
  const sender = () => stand.apps[0]!.get(ScheduledMessageSender, { strict: false });
  const repository = () => stand.apps[0]!.get(ScheduledMessagesRepository, { strict: false });

  function stored(id: string) {
    return stand.prisma.scheduledMessage.findUniqueOrThrow({ where: { id } });
  }

  async function lastSeq(channelId: string): Promise<bigint> {
    const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
    return channel.lastSeq;
  }

  /** Claims `version` and makes the claim look older than the sweep allows. */
  async function claimAndFreeze(id: string, version: number): Promise<ScheduledMessageRow> {
    const row = await repository().claimForJob(id, version);
    await stand.prisma.$executeRaw`
      UPDATE scheduled_messages SET updated_at = now() - interval '1 hour' WHERE id = ${id}::uuid`;
    return row!;
  }

  /** What the sweep does with an abandoned claim. */
  function release(row: ScheduledMessageRow): Promise<ScheduledMessageRow | null> {
    return repository().releaseStale(row.id, row.version, new Date(Date.now() - STALE_SENDING_MS));
  }

  it('publishes nothing and changes nothing; the new sender sends the new text', async () => {
    const channelId = await createChannel(stand.prisma);
    const reader = await stand.connect(stand.apps[0]!, 'reader');
    const arrived = recordEvents(reader, MESSAGE_NEW_EVENT, (payload) =>
      MessageNewEvent.parse(payload),
    );
    const { id } = await schedule(channelId, HOUR_MS, 'old text');

    const old = await claimAndFreeze(id, 1);
    expect(await release(old)).toMatchObject({ version: 2, status: 'PENDING' });
    expect((await request('PATCH', `/scheduled-messages/${id}`, { body: 'new text' })).status).toBe(
      200,
    );
    const current = await repository().claimForJob(id, 3);
    expect(current).toMatchObject({ version: 3, status: 'SENDING', body: 'new text' });

    await expect(sender().send(old, sending)).resolves.toEqual({ outcome: 'stale' });
    await sender().giveUp(old);
    expect(await repository().markSent(id, old.version, randomUUIDv7())).toBe(false);
    expect(await repository().markFailed(id, old.version, 'server.internal')).toBe(false);

    expect(await messagesOf(channelId)).toHaveLength(0);
    // The number the rolled back insert took is free again: no gap in the channel.
    expect(await lastSeq(channelId)).toBe(0n);
    expect(await stored(id)).toMatchObject({ version: 3, status: 'SENDING', messageId: null });

    await expect(sender().send(current!, sending)).resolves.toMatchObject({
      outcome: 'sent',
      message: { body: 'new text', seq: '1' },
    });
    const [message, ...others] = await messagesOf(channelId);
    expect(others).toEqual([]);
    expect(await stored(id)).toMatchObject({ status: 'SENT', messageId: message!.id });
    // The message of another version is not the late sender's success either.
    await expect(sender().send(old, sending)).resolves.toEqual({ outcome: 'stale' });
    await sender().giveUp(old);
    expect(await messagesOf(channelId)).toHaveLength(1);
    expect(await stored(id)).toMatchObject({ version: 3, status: 'SENT', messageId: message!.id });
    // Events of one channel keep their order: one for the old text would have come first.
    await arrived.waitForCount(1);
    expect(arrived.events.map((event) => event.message.body)).toEqual(['new text']);
  });

  it('does not publish a message its author deleted meanwhile', async () => {
    const channelId = await createChannel(stand.prisma);
    const { id } = await schedule(channelId, HOUR_MS);
    const old = await claimAndFreeze(id, 1);
    await release(old);
    expect((await request('DELETE', `/scheduled-messages/${id}`)).status).toBe(204);

    await expect(sender().send(old, sending)).resolves.toEqual({ outcome: 'stale' });

    expect(await messagesOf(channelId)).toHaveLength(0);
    expect(await lastSeq(channelId)).toBe(0n);
  });

  it(
    'publishes nothing when the release comes while its insert waits for the channel',
    async () => {
      const channelId = await createChannel(stand.prisma);
      const { id } = await schedule(channelId, HOUR_MS);
      const old = await claimAndFreeze(id, 1);

      const { sent } = await stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM channels WHERE id = ${channelId}::uuid FOR UPDATE`;
          const send = sender().send(old, sending);
          send.catch(() => undefined);
          await waitFor(async () => {
            expect(await waitingOn(stand.prisma, holder!.pid)).not.toBeNull();
          });
          expect(await release(old)).toMatchObject({ version: 2, status: 'PENDING' });
          // Wrapped: returning the promise itself would wait for it inside the transaction.
          return { sent: send };
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      await expect(sent).resolves.toEqual({ outcome: 'stale' });
      expect(await messagesOf(channelId)).toHaveLength(0);
      expect(await stored(id)).toMatchObject({ version: 2, status: 'PENDING' });
    },
    caseTimeout(1),
  );

  it(
    'makes a release wait for a send that is about to commit, and then change nothing',
    async () => {
      const channelId = await createChannel(stand.prisma);
      const { workspaceId, projectId } = await stand.prisma.channel.findUniqueOrThrow({
        where: { id: channelId },
      });
      const mentioned = await stand.prisma.user.create({
        data: {
          emailVerifiedAt: new Date(),
          name: 'mentioned',
          email: 'mentioned@users.invalid',
          passwordHash: '!',
          workspaceMemberships: { create: { workspaceId, role: 'MEMBER' } },
          projectMemberships: { create: { projectId: projectId!, role: 'MEMBER' } },
        },
        select: { id: true },
      });
      const { id } = await schedule(channelId, HOUR_MS, `hello <@${mentioned.id}>`);
      const row = await claimAndFreeze(id, 1);

      const { sent, released } = await stand.prisma.$transaction(
        async (tx) => {
          // The mention's foreign key waits for this row: the send stops after it marked the scheduled
          // message sent and before it commits.
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM users WHERE id = ${mentioned.id}::uuid FOR UPDATE`;
          const send = sender().send(row, sending);
          send.catch(() => undefined);
          let sendPid: number | null = null;
          await waitFor(async () => {
            sendPid = await waitingOn(stand.prisma, holder!.pid);
            expect(sendPid).not.toBeNull();
          });
          const releasing = release(row);
          releasing.catch(() => undefined);
          await waitFor(async () => {
            expect(await waitingOn(stand.prisma, sendPid!)).not.toBeNull();
          });
          return { sent: send, released: releasing };
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      await expect(sent).resolves.toMatchObject({ outcome: 'sent' });
      expect(await released).toBeNull();
      expect(await stored(id)).toMatchObject({ version: 1, status: 'SENT' });
      expect((await request('PATCH', `/scheduled-messages/${id}`, { body: 'late' })).status).toBe(
        404,
      );
      expect(await messagesOf(channelId)).toHaveLength(1);
    },
    caseTimeout(2),
  );

  it(
    'sends once when two runs of one claim race, and both answer with that message',
    async () => {
      const channelId = await createChannel(stand.prisma);
      const { id } = await schedule(channelId, HOUR_MS);
      const row = (await repository().claimForJob(id, 1))!;

      const { sends } = await stand.prisma.$transaction(
        async (tx) => {
          const [holder] = await tx.$queryRaw<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid FROM channels WHERE id = ${channelId}::uuid FOR UPDATE`;
          const first = sender().send(row, sending);
          first.catch(() => undefined);
          let firstPid: number | null = null;
          await waitFor(async () => {
            firstPid = await waitingOn(stand.prisma, holder!.pid);
            expect(firstPid).not.toBeNull();
          });
          const second = sender().send(row, sending);
          second.catch(() => undefined);
          // The second queues behind the first or beside it: both have looked for the key and missed.
          await waitFor(async () => {
            const [waiting] = await stand.prisma.$queryRaw<{ count: number }[]>`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE pg_blocking_pids(pid) && ARRAY[${holder!.pid}::int, ${firstPid}::int]`;
            expect(waiting!.count).toBeGreaterThanOrEqual(2);
          });
          return { sends: Promise.all([first, second]) };
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      const outcomes = await sends;
      const [message, ...others] = await messagesOf(channelId);
      expect(others).toEqual([]);
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ outcome: 'sent', message: { id: message!.id } });
      }
      expect(await stored(id)).toMatchObject({ status: 'SENT', messageId: message!.id });
    },
    caseTimeout(2),
  );

  it(
    'tells the author on a retry after a commit nobody heard about',
    async () => {
      const channelId = await createChannel(stand.prisma);
      const author = await stand.connect(stand.apps[0]!, 'author');
      const notices = recordEvents(author, SCHEDULED_MESSAGES_CHANGED_EVENT);
      const { id } = await schedule(channelId, HOUR_MS);
      const row = (await repository().claimForJob(id, 1))!;
      const sent = await sender().send(row, sending);
      if (sent.outcome !== 'sent') throw new Error(`Expected a sent message, got ${sent.outcome}`);
      // One for the scheduling and one for the send.
      await notices.waitForCount(2);

      const processor = new ScheduledMessagesProcessor(
        repository(),
        sender(),
        stand.apps[0]!.get(ScheduledMessageQueue, { strict: false }),
      );
      const job = {
        name: 'send',
        data: { scheduledMessageId: id, version: 1 },
        opts: { attempts: 5 },
        attemptsMade: 1,
      } as unknown as Job<SendScheduledJob, ScheduledJobResult>;
      await expect(processor.process(job)).resolves.toEqual({
        outcome: 'sent',
        messageId: sent.message.id,
      });
      await notices.waitForCount(3);

      // The last attempt failed after its commit: it stays sent, and the author hears of it.
      await sender().giveUp(row);
      await notices.waitForCount(4);
      expect(await stored(id)).toMatchObject({ status: 'SENT', messageId: sent.message.id });
      expect(await messagesOf(channelId)).toHaveLength(1);
    },
    caseTimeout(2),
  ); // Three waits of EVENT_TIMEOUT_MS, half of WAIT each.
});
