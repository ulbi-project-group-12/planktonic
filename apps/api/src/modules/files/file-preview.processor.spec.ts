// FilePreviewProcessor (UL-266) with the repository and the store mocked and the real sharp.
import { type Job, UnrecoverableError } from 'bullmq';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
    uploaderId: '00000000-0000-7000-8000-000000000002',
    storageKey: KEY,
    name: 'cat.png',
    size: 1000,
    mime: 'image/png',
    status: 'PENDING',
    createdAt: new Date('2026-12-10T10:00:00.000Z'),
    completedAt: new Date('2026-12-10T10:00:05.000Z'),
    ...overrides,
  };
}

const files = {
  findById: vi.fn<FilesRepository['findById']>(),
  markImageReady: vi.fn<FilesRepository['markImageReady']>(),
  rejectImage: vi.fn<FilesRepository['rejectImage']>(),
};
const storage = {
  read: vi.fn<StorageService['read']>(),
  write: vi.fn<StorageService['write']>(),
};

const processor = new FilePreviewProcessor(
  files as unknown as FilesRepository,
  storage as unknown as StorageService,
);

function job(): Job<FilePreviewJob, FilePreviewResult> {
  return { id: 'outbox-row-id', data: { fileId: FILE }, attemptsMade: 0 } as Job<
    FilePreviewJob,
    FilePreviewResult
  >;
}

let photo: Buffer | undefined;

beforeEach(async () => {
  for (const mock of [...Object.values(files), ...Object.values(storage)]) mock.mockReset();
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

  it('does nothing for a file that is already READY (a repeated job)', async () => {
    files.findById.mockResolvedValue(fileRow({ status: 'READY' }));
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
    await expect(processor.process(job())).resolves.toMatchObject({ outcome: 'skipped' });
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
});
