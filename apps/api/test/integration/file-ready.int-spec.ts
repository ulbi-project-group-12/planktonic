// UL-268: an image sent with a message while its previews are still being made shows as PENDING;
// once the worker's preview job sets it READY, `file:ready` reaches the channel's readers on both
// api instances (through the worker's `rt:relay` publisher, UL-259) and nobody outside the
// channel. An image READY before its message is sent gets no event: the message carries READY.
// The timer starts at the job, not at the send: the outbox relay (a 2 s tick) and BullMQ in front
// of it are covered by outbox.int-spec.ts.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import {
  FILE_READY_EVENT,
  type FileReadyEvent,
  GetMessagesResponse,
  MESSAGE_NEW_EVENT,
  MessageResponse,
} from '@app/contracts';
import type { Job } from 'bullmq';
import sharp from 'sharp';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { validateEnv, type Env } from '../../src/core/config/env.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import {
  defaultRelayClientFactory,
  RedisRelayPublisher,
} from '../../src/core/realtime/redis-relay.publisher.js';
import { s3SettingsFrom, StorageService } from '../../src/core/storage/storage.service.js';
import {
  type FilePreviewJob,
  FilePreviewProcessor,
  type FilePreviewResult,
} from '../../src/modules/files/file-preview.processor.js';
import { FilesRepository } from '../../src/modules/files/files.repository.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { DEBUG_EVENT, RealtimeService } from '../../src/modules/realtime/realtime.service.js';
import { recordEvents, waitForEvent } from './support/events.js';
import { authorization, createChannel } from './support/http.js';
import { useStand } from './support/stand.js';
import { ensureBucket } from './support/storage.js';
import { WAIT } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1', 'test-api-2'] });
const [one, two] = [() => stand.apps[0]!, () => stand.apps[1]!];
const config = new ConfigService<Env, true>(validateEnv(process.env));
const storage = new StorageService(config);

let publisher: RedisRelayPublisher;

beforeAll(async () => {
  await ensureBucket(s3SettingsFrom(config));
});

beforeEach(() => {
  publisher = new RedisRelayPublisher(config, 'test-worker-1', defaultRelayClientFactory);
});

afterEach(async () => {
  await publisher.onApplicationShutdown();
});

/** The worker's preview job, with the worker's realtime publisher. */
function runPreviewJob(fileId: string): Promise<FilePreviewResult> {
  const processor = new FilePreviewProcessor(
    new FilesRepository(stand.prisma as unknown as PrismaService),
    storage,
    publisher,
  );
  const job = { id: randomUUID(), data: { fileId }, attemptsMade: 0 } as Job<
    FilePreviewJob,
    FilePreviewResult
  >;
  return processor.process(job);
}

/** An image as `complete` leaves it (stored, PENDING, completedAt set), uploaded by the author. */
async function completedImage(channelId: string): Promise<string> {
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  const id = randomUUIDv7();
  const storageKey = `ws/${channel.workspaceId}/ch/${channelId}/${id}/${randomUUID()}`;
  const body = await sharp({
    create: { width: 800, height: 600, channels: 3, background: { r: 200, g: 120, b: 40 } },
  })
    .png()
    .toBuffer();
  await storage.write(storageKey, body, 'image/png');
  await stand.prisma.file.create({
    data: {
      id,
      workspaceId: channel.workspaceId,
      channelId,
      uploaderId: DEFAULT_AUTHOR_ID,
      storageKey,
      name: 'chart.png',
      size: body.byteLength,
      mime: 'image/png',
      status: 'PENDING',
      completedAt: new Date(),
    },
  });
  return id;
}

async function sendWith(channelId: string, fileId: string): Promise<MessageResponse> {
  const response = await fetch(`${await one().getUrl()}/api/channels/${channelId}/messages`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(one()),
    },
    body: JSON.stringify({ clientMsgId: randomUUIDv7(), body: '', attachmentIds: [fileId] }),
  });
  expect(response.status).toBe(201);
  return MessageResponse.parse(await response.json());
}

async function outsider(): Promise<string> {
  const user = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'outsider',
      email: `outsider-${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
    select: { id: true },
  });
  return user.id;
}

/** Everything sent before a debug ping has reached each client once the ping has. */
async function barrier(...clients: Parameters<typeof waitForEvent>[0][]): Promise<void> {
  const pings = clients.map((client) => waitForEvent(client, DEBUG_EVENT));
  await new Promise((resolve) => setTimeout(resolve, 300));
  one().get(RealtimeService).emitDebugPing();
  await Promise.all(pings);
}

describe('file:ready (UL-268)', () => {
  it('reaches the channel readers on both instances within 5 s, and nobody else', async () => {
    const channelId = await createChannel(stand.prisma);
    const stranger = await outsider();
    const readerOnOne = await stand.connect(one(), 'reader@1');
    const readerOnTwo = await stand.connect(two(), 'reader@2');
    const strangerOnTwo = await stand.connect(two(), 'stranger@2', { as: stranger });
    const received = {
      one: recordEvents<FileReadyEvent>(readerOnOne, FILE_READY_EVENT),
      two: recordEvents<FileReadyEvent>(readerOnTwo, FILE_READY_EVENT),
      stranger: recordEvents<FileReadyEvent>(strangerOnTwo, FILE_READY_EVENT),
    };
    await expect.poll(() => publisher.ready, WAIT).toBe(true);

    const fileId = await completedImage(channelId);
    const delivered = waitForEvent(readerOnTwo, MESSAGE_NEW_EVENT);
    const message = await sendWith(channelId, fileId);
    expect(message.attachments).toEqual([
      expect.objectContaining({ fileId, status: 'PENDING', width: null }),
    ]);
    await delivered;

    const started = Date.now();
    await expect(runPreviewJob(fileId)).resolves.toMatchObject({ outcome: 'ready' });
    await received.one.waitForCount(1);
    await received.two.waitForCount(1);
    expect(Date.now() - started).toBeLessThan(5_000);

    const expected: FileReadyEvent = {
      channelId,
      messageId: message.id,
      fileId,
      status: 'READY',
      width: 800,
      height: 600,
    };
    await barrier(readerOnOne, readerOnTwo, strangerOnTwo);
    expect(received.one.events).toEqual([expected]);
    expect(received.two.events).toEqual([expected]);
    expect(received.stranger.events).toEqual([]);

    // Whoever missed the event reads READY with the size in history.
    const history = await fetch(`${await two().getUrl()}/api/channels/${channelId}/messages`, {
      headers: { authorization: await authorization(two()) },
    });
    const stored = GetMessagesResponse.parse(await history.json()).messages.find(
      (row) => row.id === message.id,
    );
    expect(stored?.attachments).toEqual([
      expect.objectContaining({ fileId, status: 'READY', width: 800, height: 600 }),
    ]);
  });

  it('sends nothing for an image that became READY before its message', async () => {
    const channelId = await createChannel(stand.prisma);
    const reader = await stand.connect(two(), 'reader@2');
    const received = recordEvents<FileReadyEvent>(reader, FILE_READY_EVENT);
    await expect.poll(() => publisher.ready, WAIT).toBe(true);

    const fileId = await completedImage(channelId);
    await expect(runPreviewJob(fileId)).resolves.toMatchObject({ outcome: 'ready' });
    const message = await sendWith(channelId, fileId);
    expect(message.attachments).toEqual([
      expect.objectContaining({ fileId, status: 'READY', width: 800, height: 600 }),
    ]);

    await barrier(reader);
    expect(received.events).toEqual([]);
  });
});
