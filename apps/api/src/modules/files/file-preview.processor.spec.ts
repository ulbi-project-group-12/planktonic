// FilePreviewProcessor (UL-266) with the repository and the store mocked and the real sharp.
import { type Job, UnrecoverableError } from 'bullmq';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { StorageService } from '../../core/storage/storage.service.js';
import {
  type FilePreviewJob,
  FilePreviewProcessor,
  type FilePreviewResult,
} from './file-preview.processor.js';
import type { FileRow, FilesRepository } from './files.repository.js';

const FILE = '00000000-0000-7000-8000-00000000000f';
const KEY = `ws/w/ch/c/${FILE}/RANDOM`;

function fileRow(overrides: Partial<FileRow> = {}): FileRow {
  return {
    id: FILE,
    workspaceId: '00000000-0000-7000-8000-000000000005',
    channelId: '00000000-0000-7000-8000-000000000001',
    taskId: null,
    uploaderId: '00000000-0000-7000-8000-000000000002',
    storageKey: KEY,
    name: 'cat.png',
    size: 1000,
    mime: 'image/png',
    status: 'PENDING',
    createdAt: new Date('2026-12-10T10:00:00.000Z'),
    completedAt: new Date('2026-12-10T10:00:05.000Z'),
    width: null,
    height: null,
    ...overrides,
  };
}

const files = {
  findById: vi.fn<FilesRepository['findById']>(),
  markImageReady: vi.fn<FilesRepository['markImageReady']>(),
  rejectImage: vi.fn<FilesRepository['rejectImage']>(),
  findLiveMessageOf: vi.fn<FilesRepository['findLiveMessageOf']>(),
};
const realtime = {
  publishToChannel: vi.fn<RealtimePublisher['publishToChannel']>(),
};
const CHANNEL = '00000000-0000-7000-8000-000000000001';
const MESSAGE = '00000000-0000-7000-8000-000000000003';
const storage = {
  read: vi.fn<StorageService['read']>(),
  write: vi.fn<StorageService['write']>(),
  remove: vi.fn<StorageService['remove']>(),
};

const processor = new FilePreviewProcessor(
  files as unknown as FilesRepository,
  storage as unknown as StorageService,
  realtime as unknown as RealtimePublisher,
);

function job(): Job<FilePreviewJob, FilePreviewResult> {
  return { id: 'outbox-row-id', data: { fileId: FILE }, attemptsMade: 0 } as Job<
    FilePreviewJob,
    FilePreviewResult
  >;
}

let photo: Buffer | undefined;

beforeEach(async () => {
  for (const mock of [
    ...Object.values(files),
    ...Object.values(storage),
    ...Object.values(realtime),
  ]) {
    mock.mockReset();
  }
  photo ??= await sharp({
    create: { width: 1600, height: 900, channels: 3, background: { r: 10, g: 120, b: 200 } },
  })
    .png()
    .toBuffer();
  files.findById.mockResolvedValue(fileRow());
  files.markImageReady.mockResolvedValue(true);
  files.rejectImage.mockResolvedValue(true);
  storage.read.mockResolvedValue(photo);
  storage.write.mockResolvedValue();
  storage.remove.mockResolvedValue();
  files.findLiveMessageOf.mockResolvedValue({ messageId: MESSAGE, channelId: CHANNEL });
  realtime.publishToChannel.mockResolvedValue();
});

describe('FilePreviewProcessor', () => {
  it('writes both previews under keys of the file and sets READY with the size', async () => {
    await expect(processor.process(job())).resolves.toEqual({
      outcome: 'ready',
      width: 1600,
      height: 900,
    });

    expect(storage.read).toHaveBeenCalledWith(KEY);
    expect(storage.write.mock.calls.map(([key, , type]) => [key, type])).toEqual([
      [`ws/w/ch/c/${FILE}/thumb_320.webp`, 'image/webp'],
      [`ws/w/ch/c/${FILE}/preview_1280.webp`, 'image/webp'],
    ]);
    expect(files.markImageReady).toHaveBeenCalledWith(FILE, 1600, 900);
  });

  it('rewrites the same keys when a run is repeated after a crash before READY', async () => {
    await processor.process(job());
    // The first run wrote the files but "crashed": the row is still PENDING, so it runs again.
    await processor.process(job());

    const keys = storage.write.mock.calls.map(([key]) => key);
    expect(new Set(keys).size).toBe(2);
    expect(keys).toHaveLength(4);
    const [first, , second] = storage.write.mock.calls;
    expect(Buffer.from(second?.[1] ?? []).equals(Buffer.from(first?.[1] ?? []))).toBe(true);
  });

  it('does no work for a file that is already READY (a repeated job)', async () => {
    files.findById.mockResolvedValue(fileRow({ status: 'READY', width: 1600, height: 900 }));
    await expect(processor.process(job())).resolves.toMatchObject({ outcome: 'skipped' });
    expect(storage.read).not.toHaveBeenCalled();
    expect(storage.write).not.toHaveBeenCalled();
    expect(files.markImageReady).not.toHaveBeenCalled();
  });

  it.each([
    ['a missing file', null],
    ['a rejected file', fileRow({ status: 'REJECTED' })],
    ['a file that is not an image', fileRow({ mime: 'application/pdf' })],
  ])('skips %s', async (_label, row) => {
    files.findById.mockResolvedValue(row);
    await expect(processor.process(job())).resolves.toMatchObject({ outcome: 'skipped' });
    expect(storage.write).not.toHaveBeenCalled();
  });

  it('rejects an undecodable image for good: REJECTED, no previews, no retries', async () => {
    storage.read.mockResolvedValue(Buffer.from('definitely not a png'));
    await expect(processor.process(job())).rejects.toBeInstanceOf(UnrecoverableError);
    expect(files.rejectImage).toHaveBeenCalledWith(FILE);
    expect(storage.write).not.toHaveBeenCalled();
    expect(files.markImageReady).not.toHaveBeenCalled();
  });

  it('rejects an object of another format than complete detected', async () => {
    files.findById.mockResolvedValue(fileRow({ mime: 'image/jpeg' }));
    await expect(processor.process(job())).rejects.toBeInstanceOf(UnrecoverableError);
    expect(files.rejectImage).toHaveBeenCalledWith(FILE);
    expect(storage.write).not.toHaveBeenCalled();
  });

  it('reports a skip when a duplicate run settled the file first', async () => {
    files.markImageReady.mockResolvedValue(false);
    files.findById
      .mockResolvedValueOnce(fileRow())
      .mockResolvedValueOnce(fileRow({ status: 'READY' }));
    await expect(processor.process(job())).resolves.toMatchObject({ outcome: 'skipped' });
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it('removes the previews it wrote when the sweep deleted the file meanwhile (UL-766)', async () => {
    files.markImageReady.mockResolvedValue(false);
    files.findById.mockResolvedValueOnce(fileRow()).mockResolvedValueOnce(null);

    await expect(processor.process(job())).resolves.toEqual({
      outcome: 'skipped',
      reason: 'no such file',
    });
    expect(storage.remove.mock.calls.map(([key]) => key).sort()).toEqual(
      storage.write.mock.calls.map(([key]) => key).sort(),
    );
    expect(realtime.publishToChannel).not.toHaveBeenCalled();
  });

  it('removes a preview written before a failed write when the file was swept (UL-766)', async () => {
    storage.write.mockResolvedValueOnce().mockRejectedValueOnce(new Error('store down'));
    files.findById.mockResolvedValueOnce(fileRow()).mockResolvedValueOnce(null);

    await expect(processor.process(job())).resolves.toEqual({
      outcome: 'skipped',
      reason: 'no such file',
    });
    expect(storage.remove).toHaveBeenCalledTimes(2);
    expect(files.markImageReady).not.toHaveBeenCalled();
  });

  it('rethrows a store failure so BullMQ retries, and leaves the file PENDING', async () => {
    const outage = new Error('S3 unavailable');
    storage.read.mockRejectedValue(outage);
    await expect(processor.process(job())).rejects.toBe(outage);
    expect(files.rejectImage).not.toHaveBeenCalled();
    expect(files.markImageReady).not.toHaveBeenCalled();
  });

  it('rethrows a failed write before READY, so a retry finishes the job', async () => {
    storage.write.mockResolvedValueOnce().mockRejectedValueOnce(new Error('S3 timeout'));
    await expect(processor.process(job())).rejects.toThrow('S3 timeout');
    expect(files.markImageReady).not.toHaveBeenCalled();
  });

  describe('file:ready (UL-268)', () => {
    it("announces the ready image to its message's channel, after READY", async () => {
      await processor.process(job());

      expect(realtime.publishToChannel).toHaveBeenCalledExactlyOnceWith(CHANNEL, 'file:ready', {
        channelId: CHANNEL,
        messageId: MESSAGE,
        fileId: FILE,
        status: 'READY',
        width: 1600,
        height: 900,
      });
      expect(files.markImageReady.mock.invocationCallOrder[0]).toBeLessThan(
        realtime.publishToChannel.mock.invocationCallOrder[0] ?? 0,
      );
    });

    it('announces nothing for an image not attached to a live message yet', async () => {
      files.findLiveMessageOf.mockResolvedValue(null);
      await expect(processor.process(job())).resolves.toMatchObject({ outcome: 'ready' });
      expect(realtime.publishToChannel).not.toHaveBeenCalled();
    });

    it('announces nothing when a duplicate run settled the file first', async () => {
      files.markImageReady.mockResolvedValue(false);
      await processor.process(job());
      expect(files.findLiveMessageOf).not.toHaveBeenCalled();
      expect(realtime.publishToChannel).not.toHaveBeenCalled();
    });

    it('announces a rejected image as REJECTED, so its placeholder does not spin forever', async () => {
      storage.read.mockResolvedValue(Buffer.from('definitely not a png'));
      await expect(processor.process(job())).rejects.toBeInstanceOf(UnrecoverableError);
      expect(realtime.publishToChannel).toHaveBeenCalledExactlyOnceWith(CHANNEL, 'file:ready', {
        channelId: CHANNEL,
        messageId: MESSAGE,
        fileId: FILE,
        status: 'REJECTED',
      });
    });

    it('announces the result again when a repeated job finds the image settled', async () => {
      files.findById.mockResolvedValue(fileRow({ status: 'READY', width: 1600, height: 900 }));
      await processor.process(job());
      files.findById.mockResolvedValue(fileRow({ status: 'REJECTED' }));
      await processor.process(job());

      expect(realtime.publishToChannel.mock.calls.map(([, , payload]) => payload)).toEqual([
        expect.objectContaining({ status: 'READY', width: 1600, height: 900 }),
        expect.objectContaining({ status: 'REJECTED' }),
      ]);
    });

    it('announces nothing for a file complete never accepted', async () => {
      files.findById.mockResolvedValue(fileRow({ status: 'REJECTED', completedAt: null }));
      await processor.process(job());
      expect(realtime.publishToChannel).not.toHaveBeenCalled();
    });

    it('still succeeds when the message cannot be looked up: READY is stored', async () => {
      files.findLiveMessageOf.mockRejectedValue(new Error('Postgres hiccup'));
      await expect(processor.process(job())).resolves.toMatchObject({ outcome: 'ready' });
      expect(realtime.publishToChannel).not.toHaveBeenCalled();
    });
  });
});
