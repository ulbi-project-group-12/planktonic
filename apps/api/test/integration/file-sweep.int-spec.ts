// UL-766: the hourly sweep against real Postgres and S3. An orphaned file older than a week loses
// its row and every object (the final one, the upload under `uploads/`, the previews); a younger
// orphan and an attached file however old survive untouched; a repeated run finds nothing.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateEnv, type Env } from '../../src/core/config/env.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import { s3SettingsFrom, StorageService } from '../../src/core/storage/storage.service.js';
import {
  FILE_ORPHAN_MAX_AGE_MS,
  FileSweepProcessor,
  type FileSweepResult,
} from '../../src/modules/files/file-sweep.processor.js';
import { FilesRepository } from '../../src/modules/files/files.repository.js';
import { uploadKeyOf } from '../../src/modules/files/files.service.js';
import { previewKeyOf } from '../../src/modules/files/image-previews.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization, createChannel, postMessage } from './support/http.js';
import { useStand } from './support/stand.js';
import { ensureBucket } from './support/storage.js';
import { caseTimeout, LOCK_HOLD_TIMEOUT_MS, waitFor } from './support/wait.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });
const config = new ConfigService<Env, true>(validateEnv(process.env));
const storage = new StorageService(config);

beforeAll(async () => {
  await ensureBucket(s3SettingsFrom(config));
});

afterAll(() => {
  storage.onModuleDestroy();
});

function processor(): FileSweepProcessor {
  // The queue is only used to register the scheduler at bootstrap, which the test never does.
  return new FileSweepProcessor(
    new FilesRepository(stand.prisma as unknown as PrismaService),
    storage,
    {} as Queue,
  );
}

async function sweep(): Promise<FileSweepResult> {
  return processor().process();
}

const HOUR_MS = 60 * 60_000;
/** The sweep's age limit in hours: an orphan one hour older is reaped, one hour younger kept. */
const MAX_AGE_HOURS = FILE_ORPHAN_MAX_AGE_MS / HOUR_MS;

/**
 * A file row as the composer leaves it, aged `ageHours` into the past, with its object really in
 * the bucket. `withUploadObject` adds the object a never completed upload still has under
 * `uploads/`; `withPreviews` the two objects the worker writes for an image.
 */
async function orphanFile(
  channelId: string,
  options: {
    ageHours: number;
    status?: 'PENDING' | 'READY';
    mime?: string;
    withUploadObject?: boolean;
    withPreviews?: boolean;
  },
) {
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  const id = randomUUID();
  const mime = options.mime ?? 'text/plain';
  const storageKey = `ws/${channel.workspaceId}/ch/${channelId}/${id}/${randomUUID()}`;
  const body = new TextEncoder().encode('sweep me or keep me');
  await storage.write(storageKey, body, mime);
  if (options.withUploadObject) await storage.write(uploadKeyOf(storageKey), body, mime);
  if (options.withPreviews) {
    const preview = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .webp()
      .toBuffer();
    await storage.write(previewKeyOf(storageKey, 'thumb_320'), preview, 'image/webp');
    await storage.write(previewKeyOf(storageKey, 'preview_1280'), preview, 'image/webp');
  }
  await stand.prisma.file.create({
    data: {
      id,
      workspaceId: channel.workspaceId,
      channelId,
      uploaderId: DEFAULT_AUTHOR_ID,
      storageKey,
      name: 'notes.txt',
      size: body.byteLength,
      mime,
      status: options.status ?? 'READY',
      // A READY file is a completed one (UL-261); only a PENDING upload never completed has it null.
      completedAt: (options.status ?? 'READY') === 'PENDING' ? null : new Date(),
      createdAt: new Date(Date.now() - options.ageHours * HOUR_MS),
    },
  });
  return { id, storageKey };
}

const exists = (key: string) => storage.head(key).then((head) => head !== null);

describe('files.sweep on the real store', () => {
  it('reaps an orphaned file older than a week: the row and every object are gone', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await orphanFile(channelId, {
      ageHours: MAX_AGE_HOURS + 1,
      mime: 'image/png',
      withUploadObject: true,
      withPreviews: true,
    });

    const result = await sweep();

    expect(result.reaped).toBeGreaterThanOrEqual(1);
    expect(await stand.prisma.file.findUnique({ where: { id: file.id } })).toBeNull();
    expect(await exists(file.storageKey)).toBe(false);
    expect(await exists(uploadKeyOf(file.storageKey))).toBe(false);
    expect(await exists(previewKeyOf(file.storageKey, 'thumb_320'))).toBe(false);
    expect(await exists(previewKeyOf(file.storageKey, 'preview_1280'))).toBe(false);
  });

  it('keeps a younger orphan and its objects', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await orphanFile(channelId, { ageHours: MAX_AGE_HOURS - 1 });

    await sweep();

    expect(await stand.prisma.file.findUnique({ where: { id: file.id } })).not.toBeNull();
    expect(await exists(file.storageKey)).toBe(true);
  });

  it('keeps a file attached to a message however old it is', async () => {
    const api = stand.apps[0];
    if (!api) throw new Error('the stand has no api instance');
    const channelId = await createChannel(stand.prisma);
    const file = await orphanFile(channelId, { ageHours: MAX_AGE_HOURS + 1 });
    // Attached the way the composer does it: a send with the file's id (UL-263).
    const response = await fetch(`${await api.getUrl()}/api/channels/${channelId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: await authorization(api) },
      body: JSON.stringify({ clientMsgId: randomUUIDv7(), body: '', attachmentIds: [file.id] }),
    });
    expect(response.status).toBe(201);

    await sweep();

    expect(await stand.prisma.file.findUnique({ where: { id: file.id } })).not.toBeNull();
    expect(await exists(file.storageKey)).toBe(true);
  });

  it('reaps a file that was never completed, upload object included', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await orphanFile(channelId, {
      ageHours: MAX_AGE_HOURS * 2,
      status: 'PENDING',
      withUploadObject: true,
    });

    await sweep();

    expect(await stand.prisma.file.findUnique({ where: { id: file.id } })).toBeNull();
    expect(await exists(file.storageKey)).toBe(false);
    expect(await exists(uploadKeyOf(file.storageKey))).toBe(false);
  });

  it('a repeated run finds nothing to reap', async () => {
    const channelId = await createChannel(stand.prisma);
    await orphanFile(channelId, { ageHours: MAX_AGE_HOURS + 1 });

    expect((await sweep()).reaped).toBeGreaterThanOrEqual(1);
    expect((await sweep()).reaped).toBe(0);
  });

  it(
    'keeps a file attached while its delete waited on the row lock',
    async () => {
      const api = stand.apps[0];
      if (!api) throw new Error('the stand has no api instance');
      const channelId = await createChannel(stand.prisma);
      const file = await orphanFile(channelId, { ageHours: MAX_AGE_HOURS + 1 });
      const sent = await postMessage(api, channelId, 'the attach that races the sweep');
      expect(sent.status).toBe(201);
      const { id: messageId } = (await sent.json()) as { id: string };
      const repository = new FilesRepository(stand.prisma as unknown as PrismaService);
      const olderThan = new Date(Date.now() - FILE_ORPHAN_MAX_AGE_MS);
      expect((await repository.findOrphaned(olderThan, 1000)).map((row) => row.id)).toContain(
        file.id,
      );

      // The attach of a send, held open: it locks the file row and adds the attachment, and the
      // sweep's delete of that file queues on the lock before the attach commits.
      const deleted = await stand.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM files WHERE id = ${file.id}::uuid FOR UPDATE`;
          await tx.attachment.create({ data: { fileId: file.id, messageId } });
          const pending = repository.deleteIfOrphaned(file.id, olderThan);
          await waitFor(async () => {
            const [blocked] = await stand.prisma.$queryRaw<{ waiting: number }[]>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
            expect(blocked?.waiting).toBe(1);
          });
          return [pending];
        },
        { timeout: LOCK_HOLD_TIMEOUT_MS },
      );

      expect(await deleted[0]).toBeNull();
      expect(await stand.prisma.file.findUnique({ where: { id: file.id } })).not.toBeNull();
      expect(
        await stand.prisma.attachment.findUnique({ where: { fileId: file.id } }),
      ).toMatchObject({ messageId });
      expect(await exists(file.storageKey)).toBe(true);
    },
    caseTimeout(1),
  );

  it('deletes the objects of the key the row holds when deleted, not the one first read', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await orphanFile(channelId, { ageHours: MAX_AGE_HOURS + 1 });
    const repository = new FilesRepository(stand.prisma as unknown as PrismaService);
    const olderThan = new Date(Date.now() - FILE_ORPHAN_MAX_AGE_MS);
    const [read] = (await repository.findOrphaned(olderThan, 1000)).filter(
      (row) => row.id === file.id,
    );
    expect(read?.storageKey).toBe(file.storageKey);
    // A `complete` settled between the read and the delete: the row now holds the attempt's key.
    const settledKey = `${file.storageKey}-settled`;
    await stand.prisma.file.update({ where: { id: file.id }, data: { storageKey: settledKey } });

    expect(await repository.deleteIfOrphaned(file.id, olderThan)).toEqual({
      storageKey: settledKey,
      mime: 'text/plain',
    });
  });
});
