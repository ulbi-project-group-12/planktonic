// UL-266: the preview job against real Postgres and S3. An image completed by the api (PENDING,
// completedAt set) gets `thumb_320.webp` and `preview_1280.webp` next to the original, its upright
// size and READY; running the job again leaves the same two objects and the same row; an
// undecodable image is set REJECTED and fails without retries.
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { type Job, UnrecoverableError } from 'bullmq';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validateEnv, type Env } from '../../src/core/config/env.js';
import type { PrismaService } from '../../src/core/prisma/prisma.service.js';
import type { RealtimePublisher } from '../../src/core/realtime/realtime-publisher.js';
import { s3SettingsFrom, StorageService } from '../../src/core/storage/storage.service.js';
import {
  type FilePreviewJob,
  FilePreviewProcessor,
  type FilePreviewResult,
} from '../../src/modules/files/file-preview.processor.js';
import { FilesRepository } from '../../src/modules/files/files.repository.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { createChannel } from './support/http.js';
import { useStand } from './support/stand.js';
import { ensureBucket } from './support/storage.js';

const stand = useStand({ instances: [] });
const config = new ConfigService<Env, true>(validateEnv(process.env));
const storage = new StorageService(config);

beforeAll(async () => {
  await ensureBucket(s3SettingsFrom(config));
});

afterAll(() => {
  storage.onModuleDestroy();
});

function processor(): FilePreviewProcessor {
  return new FilePreviewProcessor(
    new FilesRepository(stand.prisma as unknown as PrismaService),
    storage,
    // Nothing here is attached to a message, so no event is sent (file-ready.int-spec.ts).
    { publishToChannel: () => Promise.resolve() } as unknown as RealtimePublisher,
  );
}

function job(fileId: string): Job<FilePreviewJob, FilePreviewResult> {
  return { id: randomUUID(), data: { fileId }, attemptsMade: 0 } as Job<
    FilePreviewJob,
    FilePreviewResult
  >;
}

/** A file as `complete` leaves an image: stored, PENDING, completedAt set. */
async function completedImage(body: Buffer, mime: string) {
  const channelId = await createChannel(stand.prisma);
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  const id = randomUUID();
  const storageKey = `ws/${channel.workspaceId}/ch/${channelId}/${id}/${randomUUID()}`;
  await storage.write(storageKey, body, mime);
  await stand.prisma.file.create({
    data: {
      id,
      workspaceId: channel.workspaceId,
      channelId,
      uploaderId: DEFAULT_AUTHOR_ID,
      storageKey,
      name: 'photo',
      size: body.byteLength,
      mime,
      status: 'PENDING',
      completedAt: new Date(),
    },
  });
  return { id, prefix: storageKey.slice(0, storageKey.lastIndexOf('/')) };
}

describe('files.process on the real store', () => {
  it('writes both previews, records the upright size and sets READY; a repeat changes nothing', async () => {
    // Stored 1600×900 with EXIF orientation 6: an upright 900×1600 photo.
    const photo = await sharp({
      create: { width: 1600, height: 900, channels: 3, background: { r: 30, g: 90, b: 160 } },
    })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .withExif({ IFD0: { Artist: 'not-in-previews' } })
      .toBuffer();
    const { id, prefix } = await completedImage(photo, 'image/jpeg');

    await expect(processor().process(job(id))).resolves.toEqual({
      outcome: 'ready',
      width: 900,
      height: 1600,
    });
    const row = await stand.prisma.file.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: 'READY', width: 900, height: 1600 });

    const thumb = await storage.read(`${prefix}/thumb_320.webp`);
    const preview = await storage.read(`${prefix}/preview_1280.webp`);
    expect(await sharp(thumb).metadata()).toMatchObject({
      format: 'webp',
      width: 180,
      height: 320,
    });
    expect((await sharp(preview).metadata()).exif).toBeUndefined();
    expect(preview.includes(Buffer.from('not-in-previews'))).toBe(false);

    await expect(processor().process(job(id))).resolves.toMatchObject({ outcome: 'skipped' });
    expect(await stand.prisma.file.findUniqueOrThrow({ where: { id } })).toEqual(row);
    expect((await storage.read(`${prefix}/thumb_320.webp`)).equals(thumb)).toBe(true);
  });

  it('rejects an image it cannot decode, for good', async () => {
    const broken = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(128, 3),
    ]);
    const { id, prefix } = await completedImage(broken, 'image/png');

    await expect(processor().process(job(id))).rejects.toBeInstanceOf(UnrecoverableError);
    expect(await stand.prisma.file.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: 'REJECTED',
      width: null,
    });
    expect(await storage.head(`${prefix}/thumb_320.webp`)).toBeNull();
  });
});
