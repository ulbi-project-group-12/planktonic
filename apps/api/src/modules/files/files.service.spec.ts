// FilesService rules with the repository, access and storage mocked (UL-261). The real store and
// database are exercised by test/integration/files.int-spec.ts.
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import {
  FILE_DOWNLOAD_URL_TTL_SECONDS,
  FILE_MAX_SIZE_BYTES,
  FILE_SIGN_URL_TTL_SECONDS,
  FILE_UPLOAD_URL_TTL_SECONDS,
} from '@app/contracts';
import type { ConfigService } from '@nestjs/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../core/config/env.js';
import type { AccessService } from '../../core/access/access.service.js';
import type { OutboxService } from '../../core/outbox/outbox.service.js';
import type { StorageService } from '../../core/storage/storage.service.js';
import type { DownloadTargetRow, FileRow, FilesRepository } from './files.repository.js';
import { FilesService, previewKeyOf, storageKeyOf, uploadKeyOf } from './files.service.js';

const WS = '00000000-0000-7000-8000-000000000005';
const CHANNEL = '00000000-0000-7000-8000-000000000001';
const USER = '00000000-0000-7000-8000-000000000002';
const OTHER = '00000000-0000-7000-8000-000000000009';
const FILE = '00000000-0000-7000-8000-00000000000f';

const channel = {
  id: CHANNEL,
  type: 'PUBLIC' as const,
  workspaceId: WS,
  projectId: '00000000-0000-7000-8000-000000000006',
  name: 'general',
  description: '',
  archivedAt: null,
};

function fileRow(overrides: Partial<FileRow> = {}): FileRow {
  return {
    id: FILE,
    workspaceId: WS,
    channelId: CHANNEL,
    uploaderId: USER,
    storageKey: `ws/${WS}/ch/${CHANNEL}/${FILE}/random`,
    name: 'report.pdf',
    size: 1000,
    mime: 'application/pdf',
    status: 'PENDING',
    createdAt: new Date('2026-12-10T10:00:00.000Z'),
    completedAt: null,
    width: null,
    height: null,
    ...overrides,
  };
}

const repository = {
  nextId: vi.fn<FilesRepository['nextId']>(),
  create: vi.fn<FilesRepository['create']>(),
  findById: vi.fn<FilesRepository['findById']>(),
  settle: vi.fn<FilesRepository['settle']>(),
  findDownloadTarget: vi.fn<FilesRepository['findDownloadTarget']>(),
  findDownloadTargets: vi.fn<FilesRepository['findDownloadTargets']>(),
  completeImage: vi.fn<FilesRepository['completeImage']>(),
  whileCompleting: vi.fn<FilesRepository['whileCompleting']>(),
};
const access = {
  assertCanRead: vi.fn<AccessService['assertCanRead']>(),
  can: vi.fn<AccessService['can']>(),
  listAllReadableChannelIds: vi.fn<AccessService['listAllReadableChannelIds']>(),
};
const outbox = {
  add: vi.fn<OutboxService['add']>(),
};
const storage = {
  presignPut: vi.fn<StorageService['presignPut']>(),
  head: vi.fn<StorageService['head']>(),
  presignGet: vi.fn<StorageService['presignGet']>(),
  readStart: vi.fn<StorageService['readStart']>(),
  copy: vi.fn<StorageService['copy']>(),
  remove: vi.fn<StorageService['remove']>(),
};

/** The first bytes of a real PDF: what `readStart` returns for the default file. */
const PDF_HEAD = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n', 'latin1');
/** The start of a Windows executable (MZ header). */
const EXE_HEAD = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 0x90)]);
/** The start of a PNG: signature and an IHDR chunk. */
const PNG_HEAD = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from([0, 0, 0, 13]),
  Buffer.from('IHDR'),
  Buffer.alloc(17, 1),
]);

const service = new FilesService(
  repository as unknown as FilesRepository,
  access as unknown as AccessService,
  storage as unknown as StorageService,
  { get: () => FILE_DOWNLOAD_URL_TTL_SECONDS } as unknown as ConfigService<Env, true>,
  outbox as unknown as OutboxService,
);

const body = { channelId: CHANNEL, name: 'report.pdf', size: 1000, mime: 'application/pdf' };

beforeEach(() => {
  for (const mock of [
    ...Object.values(repository),
    ...Object.values(access),
    ...Object.values(storage),
    ...Object.values(outbox),
  ]) {
    mock.mockReset();
  }
  access.assertCanRead.mockResolvedValue(channel);
  access.can.mockResolvedValue(true);
  repository.nextId.mockResolvedValue(FILE);
  repository.whileCompleting.mockImplementation((_id, work) => work());
  repository.create.mockImplementation((file) => Promise.resolve(fileRow(file)));
  storage.presignPut.mockResolvedValue('https://files.example.test/signed');
  storage.presignGet.mockResolvedValue('https://files.example.test/get');
  storage.readStart.mockResolvedValue(PDF_HEAD);
  storage.copy.mockResolvedValue(true);
  storage.remove.mockResolvedValue(undefined);
});

describe('storageKeyOf', () => {
  it('builds ws/{ws}/ch/{ch}/{file}/{random} with a fresh random tail', () => {
    const first = storageKeyOf(WS, CHANNEL, FILE);
    const second = storageKeyOf(WS, CHANNEL, FILE);
    expect(first).toMatch(new RegExp(`^ws/${WS}/ch/${CHANNEL}/${FILE}/[A-Za-z0-9_-]{22}$`));
    expect(first).not.toBe(second);
  });
});

describe('FilesService.createUploadUrl', () => {
  it('stores a PENDING file under a server-made key and signs a 5-minute PUT', async () => {
    const result = await service.createUploadUrl(USER, { ...body, name: '../../etc/passwd.pdf' });

    const created = repository.create.mock.calls[0]?.[0];
    expect(created).toMatchObject({
      id: FILE,
      workspaceId: WS,
      channelId: CHANNEL,
      uploaderId: USER,
      size: 1000,
      mime: 'application/pdf',
    });
    expect(created?.storageKey.startsWith(`ws/${WS}/ch/${CHANNEL}/${FILE}/`)).toBe(true);
    expect(created?.storageKey).not.toContain('passwd');
    // The PUT goes to the upload key, never to the key the file is served from.
    expect(storage.presignPut).toHaveBeenCalledWith({
      key: `uploads/${created?.storageKey ?? ''}`,
      contentType: 'application/pdf',
      contentLength: 1000,
      expiresIn: FILE_UPLOAD_URL_TTL_SECONDS,
    });
    expect(result).toMatchObject({
      file: { id: FILE, status: 'PENDING', size: 1000 },
      uploadUrl: 'https://files.example.test/signed',
      uploadHeaders: { 'Content-Type': 'application/pdf' },
    });
    expect(result.file).not.toHaveProperty('storageKey');
  });

  it('answers 404 for a channel the user cannot read, and stores nothing', async () => {
    access.assertCanRead.mockRejectedValue(new NotFoundException());
    await expect(service.createUploadUrl(USER, body)).rejects.toBeInstanceOf(NotFoundException);
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('answers 403 file.upload_forbidden without the right to write there', async () => {
    access.can.mockResolvedValue(false);
    await expect(service.createUploadUrl(USER, body)).rejects.toMatchObject({
      response: { statusCode: 403, code: 'file.upload_forbidden' },
    });
    expect(access.can).toHaveBeenCalledWith({ id: USER }, 'channel.message.send', { channel });
    expect(repository.create).not.toHaveBeenCalled();
  });

  it('answers 413 file.too_large past 25 MiB, and stores nothing', async () => {
    await expect(
      service.createUploadUrl(USER, { ...body, size: FILE_MAX_SIZE_BYTES + 1 }),
    ).rejects.toBeInstanceOf(PayloadTooLargeException);
    expect(repository.create).not.toHaveBeenCalled();
  });

  it.each(['image/svg+xml', 'application/x-msdownload', 'text/html', 'application/octet-stream'])(
    'answers 415 file.type_not_allowed for a declared %s, and stores nothing',
    async (mime) => {
      await expect(service.createUploadUrl(USER, { ...body, mime })).rejects.toMatchObject({
        response: { statusCode: 415, code: 'file.type_not_allowed' },
      });
      expect(repository.create).not.toHaveBeenCalled();
    },
  );

  it('stores and signs the canonical form of an alias', async () => {
    await service.createUploadUrl(USER, { ...body, mime: 'image/jpg' });
    expect(repository.create.mock.calls[0]?.[0].mime).toBe('image/jpeg');
    expect(storage.presignPut).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: 'image/jpeg' }),
    );
  });

  it('accepts exactly 25 MiB', async () => {
    await service.createUploadUrl(USER, { ...body, size: FILE_MAX_SIZE_BYTES });
    expect(repository.create).toHaveBeenCalledOnce();
  });
});

describe('uploadKeyOf', () => {
  it('puts the upload under uploads/, apart from the served key', () => {
    expect(uploadKeyOf('ws/a/ch/b/c/d')).toBe('uploads/ws/a/ch/b/c/d');
  });
});

describe('FilesService.complete', () => {
  it('settles READY when the stored object has the declared size', async () => {
    repository.findById.mockResolvedValue(fileRow());
    storage.head.mockResolvedValue({ size: 1000, contentType: 'application/pdf' });
    repository.settle.mockResolvedValue(fileRow({ status: 'READY' }));

    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });
    expect(repository.settle).toHaveBeenCalledWith(FILE, 'READY', 1000, 'application/pdf');
  });

  it('copies the upload to the served key first and checks only that copy', async () => {
    const row = fileRow();
    repository.findById.mockResolvedValue(row);
    storage.head.mockResolvedValue({ size: 1000, contentType: 'application/pdf' });
    repository.settle.mockResolvedValue(fileRow({ status: 'READY' }));

    await service.complete(USER, FILE);

    expect(storage.copy).toHaveBeenCalledWith(`uploads/${row.storageKey}`, row.storageKey);
    expect(storage.remove).toHaveBeenCalledWith(`uploads/${row.storageKey}`);
    expect(storage.head).toHaveBeenCalledWith(row.storageKey);
    expect(storage.readStart).toHaveBeenCalledWith(row.storageKey, expect.any(Number));
    const copied = storage.copy.mock.invocationCallOrder[0] ?? Infinity;
    expect(copied).toBeLessThan(storage.head.mock.invocationCallOrder[0] ?? 0);
    expect(copied).toBeLessThan(storage.readStart.mock.invocationCallOrder[0] ?? 0);
  });

  it('runs the copy and the checks under the file lock, on the row read again there', async () => {
    repository.findById
      .mockResolvedValueOnce(fileRow())
      .mockResolvedValueOnce(fileRow({ status: 'READY' }));

    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });

    expect(repository.whileCompleting).toHaveBeenCalledWith(FILE, expect.any(Function));
    // Another call settled it while this one waited for the lock: nothing is copied again.
    expect(storage.copy).not.toHaveBeenCalled();
    expect(repository.settle).not.toHaveBeenCalled();
  });

  it('never lets an overlapping complete copy swapped bytes over a file already READY', async () => {
    // The lock as Postgres gives it: one holder per file id, the next starts after it ends.
    let held = Promise.resolve();
    repository.whileCompleting.mockImplementation((_id, work) => {
      const run = held.then(work);
      held = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    });
    let row = fileRow();
    repository.findById.mockImplementation(() => Promise.resolve(row));
    repository.settle.mockImplementation((_id, status, size, mime) => {
      if (row.status === 'PENDING') row = fileRow({ status, size, mime: mime ?? row.mime });
      return Promise.resolve(row);
    });
    storage.head.mockResolvedValue({ size: 1000, contentType: 'application/pdf' });
    // A's copy holds the checked PDF; anything copied later would be the swapped bytes.
    storage.readStart.mockResolvedValueOnce(PDF_HEAD).mockResolvedValue(EXE_HEAD);

    const [a, b] = await Promise.all([service.complete(USER, FILE), service.complete(USER, FILE)]);

    expect(a.status).toBe('READY');
    expect(b.status).toBe('READY');
    expect(storage.copy).toHaveBeenCalledTimes(1);
    expect(storage.readStart).toHaveBeenCalledTimes(1);
    expect(repository.settle).toHaveBeenCalledExactlyOnceWith(
      FILE,
      'READY',
      1000,
      'application/pdf',
    );
  });

  it('settles even when deleting the upload object fails', async () => {
    repository.findById.mockResolvedValue(fileRow());
    storage.remove.mockRejectedValue(new Error('S3 hiccup'));
    storage.head.mockResolvedValue({ size: 1000, contentType: 'application/pdf' });
    repository.settle.mockResolvedValue(fileRow({ status: 'READY' }));
    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });
  });

  it('checks the served copy left by an earlier attempt when the upload object is gone', async () => {
    repository.findById.mockResolvedValue(fileRow());
    storage.copy.mockResolvedValue(false);
    storage.head.mockResolvedValue({ size: 1000, contentType: 'application/pdf' });
    repository.settle.mockResolvedValue(fileRow({ status: 'READY' }));

    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it('rejects content of another type than declared, with 415 file.type_mismatch', async () => {
    repository.findById.mockResolvedValue(fileRow({ mime: 'image/png', name: 'cat.png' }));
    storage.head.mockResolvedValue({ size: 1000, contentType: 'image/png' });
    storage.readStart.mockResolvedValue(EXE_HEAD);
    await expect(service.complete(USER, FILE)).rejects.toMatchObject({
      response: { statusCode: 415, code: 'file.type_mismatch' },
    });
    expect(repository.settle).toHaveBeenCalledWith(FILE, 'REJECTED', 1000);
  });

  it.each([
    ['a missing file', null],
    ["someone else's file", fileRow({ uploaderId: OTHER })],
  ])('answers 404 for %s', async (_label, row) => {
    repository.findById.mockResolvedValue(row);
    await expect(service.complete(USER, FILE)).rejects.toMatchObject({
      response: { statusCode: 404, code: 'file.not_found' },
    });
    expect(storage.head).not.toHaveBeenCalled();
  });

  it('returns a READY file again without touching the store', async () => {
    repository.findById.mockResolvedValue(fileRow({ status: 'READY' }));
    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });
    expect(storage.head).not.toHaveBeenCalled();
  });

  it('answers 409 file.rejected for a file rejected earlier', async () => {
    repository.findById.mockResolvedValue(fileRow({ status: 'REJECTED' }));
    await expect(service.complete(USER, FILE)).rejects.toMatchObject({
      response: { statusCode: 409, code: 'file.rejected' },
    });
  });

  it('answers 409 file.not_uploaded while the object is missing, and keeps it PENDING', async () => {
    repository.findById.mockResolvedValue(fileRow());
    storage.head.mockResolvedValue(null);
    await expect(service.complete(USER, FILE)).rejects.toBeInstanceOf(ConflictException);
    expect(repository.settle).not.toHaveBeenCalled();
  });

  it('rejects an object over 25 MiB by its real size, whatever was declared', async () => {
    repository.findById.mockResolvedValue(fileRow());
    storage.head.mockResolvedValue({ size: FILE_MAX_SIZE_BYTES + 1, contentType: undefined });
    await expect(service.complete(USER, FILE)).rejects.toMatchObject({
      response: { statusCode: 413, code: 'file.too_large' },
    });
    expect(repository.settle).toHaveBeenCalledWith(FILE, 'REJECTED', FILE_MAX_SIZE_BYTES + 1);
  });

  it('rejects an object of another size than declared', async () => {
    repository.findById.mockResolvedValue(fileRow());
    storage.head.mockResolvedValue({ size: 999, contentType: 'application/pdf' });
    await expect(service.complete(USER, FILE)).rejects.toMatchObject({
      response: { statusCode: 409, code: 'file.size_mismatch' },
    });
    expect(repository.settle).toHaveBeenCalledWith(FILE, 'REJECTED', 999);
  });

  it('answers 403 once the uploader may no longer write to the channel', async () => {
    repository.findById.mockResolvedValue(fileRow());
    access.can.mockResolvedValue(false);
    await expect(service.complete(USER, FILE)).rejects.toBeInstanceOf(ForbiddenException);
    expect(storage.head).not.toHaveBeenCalled();
  });

  it('answers 409 file.rejected when a concurrent complete rejected it first', async () => {
    repository.findById.mockResolvedValue(fileRow());
    storage.head.mockResolvedValue({ size: 1000, contentType: 'application/pdf' });
    repository.settle.mockResolvedValue(fileRow({ status: 'REJECTED' }));
    await expect(service.complete(USER, FILE)).rejects.toMatchObject({
      response: { statusCode: 409, code: 'file.rejected' },
    });
  });

  describe('an image (UL-266)', () => {
    const image = { mime: 'image/png', name: 'cat.png' };
    const tx = { marker: 'tx' };

    beforeEach(() => {
      storage.head.mockResolvedValue({ size: 1000, contentType: 'image/png' });
      storage.readStart.mockResolvedValue(PNG_HEAD);
      repository.completeImage.mockImplementation(async (_id, _size, _mime, afterUpdate) => {
        await afterUpdate(tx as never);
        return fileRow({ ...image, completedAt: new Date() });
      });
    });

    it('stays PENDING and writes file.uploaded in the same transaction', async () => {
      repository.findById.mockResolvedValue(fileRow(image));

      await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'PENDING' });
      expect(repository.completeImage).toHaveBeenCalledWith(
        FILE,
        1000,
        'image/png',
        expect.any(Function),
      );
      expect(outbox.add).toHaveBeenCalledWith(tx, 'file.uploaded', { fileId: FILE });
      expect(repository.settle).not.toHaveBeenCalled();
    });

    it('returns a completed image as it is, without a second event', async () => {
      repository.findById.mockResolvedValue(fileRow({ ...image, completedAt: new Date() }));

      await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'PENDING' });
      expect(storage.head).not.toHaveBeenCalled();
      expect(repository.completeImage).not.toHaveBeenCalled();
      expect(outbox.add).not.toHaveBeenCalled();
    });

    it('answers 409 file.rejected when the worker rejected it meanwhile', async () => {
      repository.findById.mockResolvedValue(fileRow(image));
      repository.completeImage.mockResolvedValue(fileRow({ ...image, status: 'REJECTED' }));
      await expect(service.complete(USER, FILE)).rejects.toMatchObject({
        response: { statusCode: 409, code: 'file.rejected' },
      });
    });

    it('settles a non-image READY at once, with no event', async () => {
      repository.findById.mockResolvedValue(fileRow());
      storage.head.mockResolvedValue({ size: 1000, contentType: 'application/pdf' });
      storage.readStart.mockResolvedValue(PDF_HEAD);
      repository.settle.mockResolvedValue(fileRow({ status: 'READY' }));

      await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });
      expect(repository.completeImage).not.toHaveBeenCalled();
      expect(outbox.add).not.toHaveBeenCalled();
    });
  });
});

function attached(overrides: Partial<DownloadTargetRow> = {}): DownloadTargetRow {
  return {
    ...fileRow({ status: 'READY' }),
    width: null,
    message: { channelId: CHANNEL, deletedAt: null },
    ...overrides,
  };
}

describe('FilesService.download (UL-264)', () => {
  it('signs a short GET as an attachment for a reader of the channel', async () => {
    repository.findDownloadTarget.mockResolvedValue(attached());
    const before = Date.now();

    const result = await service.download(OTHER, FILE);

    expect(access.can).toHaveBeenCalledWith({ id: OTHER }, 'channel.read', { channelId: CHANNEL });
    expect(storage.presignGet).toHaveBeenCalledWith({
      key: `ws/${WS}/ch/${CHANNEL}/${FILE}/random`,
      expiresIn: FILE_DOWNLOAD_URL_TTL_SECONDS,
      downloadName: 'report.pdf',
      disposition: 'attachment',
      contentType: 'application/pdf',
    });
    expect(FILE_DOWNLOAD_URL_TTL_SECONDS).toBeLessThanOrEqual(300);
    expect(result.url).toBe('https://files.example.test/get');
    const expires = new Date(result.expiresAt).getTime();
    expect(expires).toBeGreaterThanOrEqual(before + FILE_DOWNLOAD_URL_TTL_SECONDS * 1000);
    expect(expires).toBeLessThanOrEqual(Date.now() + FILE_DOWNLOAD_URL_TTL_SECONDS * 1000);
  });

  it('lets a raster image open inline', async () => {
    repository.findDownloadTarget.mockResolvedValue(
      attached({ name: 'cat.png', mime: 'image/png' }),
    );
    await service.download(USER, FILE);
    expect(storage.presignGet).toHaveBeenCalledWith(
      expect.objectContaining({ disposition: 'inline', contentType: 'image/png' }),
    );
  });

  it('sends a raster image as an attachment when asked (UL-269)', async () => {
    repository.findDownloadTarget.mockResolvedValue(
      attached({ name: 'cat.png', mime: 'image/png' }),
    );
    await service.download(USER, FILE, 'attachment');
    expect(storage.presignGet).toHaveBeenCalledWith(
      expect.objectContaining({ disposition: 'attachment', contentType: 'image/png' }),
    );
  });

  it('sends an SVG as an attachment, never inline', async () => {
    repository.findDownloadTarget.mockResolvedValue(
      attached({ name: 'logo.svg', mime: 'image/svg+xml' }),
    );
    await service.download(USER, FILE);
    expect(storage.presignGet).toHaveBeenCalledWith(
      expect.objectContaining({ disposition: 'attachment', contentType: 'image/svg+xml' }),
    );
  });

  it('answers 403 file.download_forbidden to someone who cannot read the channel', async () => {
    repository.findDownloadTarget.mockResolvedValue(attached());
    access.can.mockResolvedValue(false);
    await expect(service.download(OTHER, FILE)).rejects.toMatchObject({
      response: { statusCode: 403, code: 'file.download_forbidden' },
    });
    expect(storage.presignGet).not.toHaveBeenCalled();
  });

  it('answers 404 for a missing file and for a file with no message, even to its uploader', async () => {
    repository.findDownloadTarget.mockResolvedValue(null);
    await expect(service.download(USER, FILE)).rejects.toBeInstanceOf(NotFoundException);
    repository.findDownloadTarget.mockResolvedValue(attached({ message: null }));
    await expect(service.download(USER, FILE)).rejects.toMatchObject({
      response: { statusCode: 404, code: 'file.not_found' },
    });
    expect(storage.presignGet).not.toHaveBeenCalled();
  });

  it('answers 404 for a file that is not READY or whose message was deleted', async () => {
    repository.findDownloadTarget.mockResolvedValue(attached({ status: 'PENDING' }));
    await expect(service.download(USER, FILE)).rejects.toBeInstanceOf(NotFoundException);
    repository.findDownloadTarget.mockResolvedValue(
      attached({ message: { channelId: CHANNEL, deletedAt: new Date() } }),
    );
    await expect(service.download(USER, FILE)).rejects.toBeInstanceOf(NotFoundException);
    expect(storage.presignGet).not.toHaveBeenCalled();
  });
});

describe('FilesService.sign (UL-265)', () => {
  const FOREIGN_CHANNEL = '00000000-0000-7000-8000-0000000000c2';
  const id = (n: number) => `00000000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
  const keyOf = (fileId: string) => `ws/${WS}/ch/${CHANNEL}/${fileId}/random`;

  beforeEach(() => {
    access.listAllReadableChannelIds.mockResolvedValue([CHANNEL]);
    storage.presignGet.mockImplementation(({ key }) =>
      Promise.resolve(`https://files.example.test/${key}`),
    );
  });

  it('signs only the files the caller may read, in the requested order', async () => {
    repository.findDownloadTargets.mockResolvedValue([
      attached({ id: id(1), storageKey: keyOf(id(1)) }),
      attached({ id: id(2), message: { channelId: FOREIGN_CHANNEL, deletedAt: null } }),
      attached({ id: id(3), status: 'PENDING' }),
      attached({ id: id(4), message: null }),
      attached({ id: id(5), message: { channelId: CHANNEL, deletedAt: new Date() } }),
    ]);

    const result = await service.sign(USER, [id(6), id(1), id(2), id(3), id(4), id(5), id(1)]);

    expect(result.files).toEqual([
      { id: id(6), status: 'unavailable' },
      {
        id: id(1),
        status: 'signed',
        url: `https://files.example.test/${keyOf(id(1))}`,
        thumbUrl: null,
        previewUrl: null,
      },
      { id: id(2), status: 'unavailable' },
      { id: id(3), status: 'unavailable' },
      { id: id(4), status: 'unavailable' },
      { id: id(5), status: 'unavailable' },
    ]);
    expect(storage.presignGet).toHaveBeenCalledTimes(1);
    expect(storage.presignGet).toHaveBeenCalledWith(
      expect.objectContaining({ expiresIn: FILE_SIGN_URL_TTL_SECONDS, disposition: 'attachment' }),
    );
  });

  it('asks the database the same number of times for 1 file and for 50', async () => {
    const many = Array.from({ length: 50 }, (_, n) => id(n + 1));
    for (const ids of [[id(1)], many]) {
      repository.findDownloadTargets.mockClear();
      access.listAllReadableChannelIds.mockClear();
      repository.findDownloadTargets.mockResolvedValue(
        ids.map((fileId) => attached({ id: fileId, storageKey: keyOf(fileId) })),
      );

      const result = await service.sign(USER, ids);

      expect(result.files.every((file) => file.status === 'signed')).toBe(true);
      expect(repository.findDownloadTargets).toHaveBeenCalledTimes(1);
      expect(access.listAllReadableChannelIds).toHaveBeenCalledTimes(1);
      expect(access.can).not.toHaveBeenCalled();
      expect(repository.findDownloadTarget).not.toHaveBeenCalled();
    }
  });

  it('skips the access look-up when nothing could be served', async () => {
    repository.findDownloadTargets.mockResolvedValue([]);
    const result = await service.sign(USER, [id(1)]);
    expect(result.files).toEqual([{ id: id(1), status: 'unavailable' }]);
    expect(access.listAllReadableChannelIds).not.toHaveBeenCalled();
  });

  it('gives an image its previews once the worker made them, the original until then', async () => {
    repository.findDownloadTargets.mockResolvedValue([
      attached({ id: id(1), storageKey: keyOf(id(1)), name: 'cat.png', mime: 'image/png' }),
      attached({
        id: id(2),
        storageKey: keyOf(id(2)),
        name: 'dog.jpg',
        mime: 'image/jpeg',
        width: 1600,
      }),
    ]);

    const [first, second] = (await service.sign(USER, [id(1), id(2)])).files;

    const original = `https://files.example.test/${keyOf(id(1))}`;
    expect(first).toEqual({
      id: id(1),
      status: 'signed',
      url: original,
      thumbUrl: original,
      previewUrl: original,
    });
    expect(second).toEqual({
      id: id(2),
      status: 'signed',
      url: `https://files.example.test/${keyOf(id(2))}`,
      thumbUrl: `https://files.example.test/${previewKeyOf(keyOf(id(2)), 'thumb_320')}`,
      previewUrl: `https://files.example.test/${previewKeyOf(keyOf(id(2)), 'preview_1280')}`,
    });
    expect(storage.presignGet).toHaveBeenCalledWith(
      expect.objectContaining({ contentType: 'image/webp', disposition: 'inline' }),
    );
  });

  it('keeps an expiry of about ten minutes', async () => {
    repository.findDownloadTargets.mockResolvedValue([]);
    const before = Date.now();
    const { expiresAt } = await service.sign(USER, [id(1)]);
    expect(FILE_SIGN_URL_TTL_SECONDS).toBe(600);
    expect(new Date(expiresAt).getTime()).toBeGreaterThanOrEqual(before + 600_000);
  });
});

describe('previewKeyOf', () => {
  it('puts a preview next to the original under the file prefix', () => {
    expect(previewKeyOf(`ws/w/ch/c/${FILE}/random`, 'thumb_320')).toBe(
      `ws/w/ch/c/${FILE}/thumb_320.webp`,
    );
  });
});
