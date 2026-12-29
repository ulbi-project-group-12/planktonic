// FilesService rules with the repository, access and storage mocked (UL-261). The real store and
// database are exercised by test/integration/files.int-spec.ts.
import { setImmediate as nextTick } from 'node:timers/promises';
import { ForbiddenException, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import {
  FILE_DOWNLOAD_URL_TTL_SECONDS,
  FILE_MAX_SIZE_BYTES,
  FILE_SIGN_URL_TTL_SECONDS,
  FILE_UPLOAD_URL_TTL_SECONDS,
} from '@app/contracts';
import type { ConfigService } from '@nestjs/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../core/config/env.js';
import type { AccessService } from '../../core/access/access.service.js';
import { ActorContext } from '../../core/access/actor-context.js';
import type { OutboxService } from '../../core/outbox/outbox.service.js';
import type { StorageService } from '../../core/storage/storage.service.js';
import type { DownloadTargetRow, FileRow, FilesRepository } from './files.repository.js';
import {
  channelOwnerOf,
  FilesService,
  previewKeyOf,
  storageKeyOf,
  uploadKeyOf,
} from './files.service.js';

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
    taskId: null,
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
  claimCompletion: vi.fn<FilesRepository['claimCompletion']>(),
  releaseCompletion: vi.fn<FilesRepository['releaseCompletion']>(),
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
  repository.create.mockImplementation((file) => Promise.resolve(fileRow(file)));
  storage.presignPut.mockResolvedValue('https://files.example.test/signed');
  storage.presignGet.mockResolvedValue('https://files.example.test/get');
  storage.readStart.mockResolvedValue(PDF_HEAD);
  storage.copy.mockResolvedValue(true);
  storage.remove.mockResolvedValue(undefined);
});

describe('storageKeyOf', () => {
  it('builds ws/{ws}/ch/{ch}/{file}/{random} with a fresh random tail', () => {
    const first = storageKeyOf(WS, channelOwnerOf(CHANNEL), FILE);
    const second = storageKeyOf(WS, channelOwnerOf(CHANNEL), FILE);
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
  // The files row as FilesRepository keeps it: a claim takes a free or run-out lease, a settle
  // applies only under the caller's own live lease, writes the checked key and clears the lease.
  // `now` is the database clock. `objects` is the bucket: key → bytes.
  let row: FileRow | null;
  let lease: Date | null;
  let now: number;
  let objects: Map<string, Buffer>;
  const tx = { marker: 'tx' };
  const ORIGINAL = fileRow().storageKey;
  const UPLOAD = `uploads/${ORIGINAL}`;

  function store(next: FileRow | null) {
    row = next;
    lease = null;
  }

  /** A copy the store has started and finishes only when `finish` is called (late or not). */
  function gateNextCopy() {
    const gate: { finish: () => void; fail: (error: Error) => void } = {
      finish: () => undefined,
      fail: () => undefined,
    };
    storage.copy.mockImplementationOnce((from, to) => {
      const bytes = objects.get(from);
      return new Promise((resolve, reject) => {
        gate.finish = () => {
          if (bytes !== undefined) objects.set(to, bytes);
          resolve(bytes !== undefined);
        };
        gate.fail = (error) => {
          reject(error);
        };
      });
    });
    return gate;
  }

  const live = (held: Date) => lease === held && held.getTime() >= now;
  const failure = (statusCode: number, code: string) => ({ response: { statusCode, code } });
  const served = () => (row === null ? undefined : objects.get(row.storageKey));

  beforeEach(() => {
    store(fileRow());
    now = Date.parse('2026-12-11T10:00:00Z');
    objects = new Map([[UPLOAD, PDF_HEAD]]);
    storage.copy.mockImplementation((from, to) => {
      const bytes = objects.get(from);
      if (bytes !== undefined) objects.set(to, bytes);
      return Promise.resolve(bytes !== undefined);
    });
    storage.head.mockImplementation((key) =>
      Promise.resolve(objects.has(key) ? { size: 1000, contentType: 'application/pdf' } : null),
    );
    storage.readStart.mockImplementation((key) => Promise.resolve(objects.get(key) ?? Buffer.of()));
    storage.remove.mockImplementation((key) => {
      objects.delete(key);
      return Promise.resolve();
    });
    repository.findById.mockImplementation(() => Promise.resolve(row));
    repository.claimCompletion.mockImplementation(() => {
      if (row?.status !== 'PENDING' || row.completedAt !== null) return Promise.resolve(null);
      if (lease !== null && lease.getTime() >= now) return Promise.resolve(null);
      lease = new Date(now + 60_000);
      return Promise.resolve(lease);
    });
    repository.settle.mockImplementation((_id, held, status, size, mime, storageKey) => {
      if (row?.status !== 'PENDING' || !live(held)) return Promise.resolve(false);
      row = {
        ...row,
        status,
        size,
        mime: mime ?? row.mime,
        storageKey: storageKey ?? row.storageKey,
        completedAt: new Date(now),
      };
      lease = null;
      return Promise.resolve(true);
    });
    repository.completeImage.mockImplementation(
      async (_id, held, storageKey, size, mime, afterUpdate) => {
        if (row?.status !== 'PENDING' || row.completedAt !== null || !live(held)) return false;
        row = { ...row, storageKey, size, mime, completedAt: new Date(now) };
        lease = null;
        await afterUpdate(tx as never);
        return true;
      },
    );
    repository.releaseCompletion.mockImplementation((_id, held) => {
      if (lease === held) lease = null;
      return Promise.resolve();
    });
  });

  it('settles READY on a copy of its own attempt, which becomes the served key', async () => {
    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });

    const attempt = storage.copy.mock.calls[0]?.[1];
    expect(attempt).toMatch(new RegExp(`^ws/${WS}/ch/${CHANNEL}/${FILE}/[\\w-]{22}$`));
    expect(attempt).not.toBe(ORIGINAL);
    expect(repository.settle).toHaveBeenCalledWith(
      FILE,
      expect.any(Date),
      'READY',
      1000,
      'application/pdf',
      attempt,
    );
    expect(row?.storageKey).toBe(attempt);
    expect(served()).toBe(PDF_HEAD);
    expect(lease).toBeNull();
  });

  it('checks only the copy, and deletes the upload object only after the settle', async () => {
    await service.complete(USER, FILE);

    const signal: unknown = expect.any(AbortSignal);
    const attempt = storage.copy.mock.calls[0]?.[1] ?? '';
    expect(storage.copy).toHaveBeenCalledWith(UPLOAD, attempt, signal);
    expect(storage.head).toHaveBeenCalledWith(attempt, signal);
    expect(storage.readStart).toHaveBeenCalledWith(attempt, expect.any(Number), signal);
    expect(storage.remove).toHaveBeenCalledExactlyOnceWith(UPLOAD);
    const settled = repository.settle.mock.invocationCallOrder[0] ?? Infinity;
    expect(repository.claimCompletion.mock.invocationCallOrder[0]).toBeLessThan(
      storage.copy.mock.invocationCallOrder[0] ?? 0,
    );
    expect(settled).toBeLessThan(storage.remove.mock.invocationCallOrder[0] ?? 0);
    expect(objects.has(UPLOAD)).toBe(false);
  });

  it('answers 409 file.completing while another call holds the file, and touches nothing', async () => {
    lease = new Date(now + 1000);

    await expect(service.complete(USER, FILE)).rejects.toMatchObject(
      failure(409, 'file.completing'),
    );
    expect(storage.copy).not.toHaveBeenCalled();
    expect(repository.settle).not.toHaveBeenCalled();
  });

  it('answers from the row when another call settled it before this one could claim it', async () => {
    repository.claimCompletion.mockImplementationOnce(() => {
      row = fileRow({ status: 'READY' });
      return Promise.resolve(null);
    });

    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });
    expect(storage.copy).not.toHaveBeenCalled();
  });

  it('never lets an overlapping complete copy swapped bytes over a file already READY', async () => {
    const copyA = gateNextCopy();
    const a = service.complete(USER, FILE);
    await vi.waitFor(() => {
      expect(storage.copy).toHaveBeenCalledTimes(1);
    });
    // B comes with swapped bytes PUT through the same link while A copies.
    objects.set(UPLOAD, EXE_HEAD);
    await expect(service.complete(USER, FILE)).rejects.toMatchObject(
      failure(409, 'file.completing'),
    );
    copyA.finish();
    await expect(a).resolves.toMatchObject({ status: 'READY' });

    // B retried: the file is settled, so nothing is copied again.
    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });
    expect(storage.copy).toHaveBeenCalledTimes(1);
    expect(served()).toBe(PDF_HEAD);
  });

  it('keeps a copy that finishes after its call gave up away from the served key', async () => {
    // A's copy of swapped bytes is aborted on the client but the store goes on with it.
    objects.set(UPLOAD, EXE_HEAD);
    const copyA = gateNextCopy();
    const a = service.complete(USER, FILE);
    await vi.waitFor(() => {
      expect(storage.copy).toHaveBeenCalledTimes(1);
    });
    copyA.fail(new DOMException('aborted', 'AbortError'));
    await expect(a).rejects.toThrow('aborted');
    // No release on a storage failure: the lease stays until it runs out.
    expect(repository.releaseCompletion).not.toHaveBeenCalled();
    await expect(service.complete(USER, FILE)).rejects.toMatchObject(
      failure(409, 'file.completing'),
    );

    // The lease ran out; the uploader PUT good bytes; B checks them and settles READY.
    now += 61_000;
    objects.set(UPLOAD, PDF_HEAD);
    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });
    const attemptA = storage.copy.mock.calls[0]?.[1] ?? '';
    const attemptB = storage.copy.mock.calls[1]?.[1] ?? '';
    expect(row?.storageKey).toBe(attemptB);

    // Only now does A's copy land: on A's own key, never on the served one.
    copyA.finish();
    expect(objects.get(attemptA)).toBe(EXE_HEAD);
    expect(attemptA).not.toBe(attemptB);
    expect(served()).toBe(PDF_HEAD);
  });

  it('settles nothing once its lease ran out, discards its copy and answers 409 file.completing', async () => {
    const copyA = gateNextCopy();
    const a = service.complete(USER, FILE);
    await vi.waitFor(() => {
      expect(storage.copy).toHaveBeenCalledTimes(1);
    });
    now += 61_000;
    // B claims the file anew and rejects the swapped bytes it copied.
    objects.set(UPLOAD, EXE_HEAD);
    await expect(service.complete(USER, FILE)).rejects.toMatchObject(
      failure(415, 'file.type_mismatch'),
    );
    copyA.finish();
    await expect(a).rejects.toMatchObject(failure(409, 'file.completing'));
    expect(row?.status).toBe('REJECTED');
    expect(row?.storageKey).toBe(ORIGINAL);
    // Neither attempt left an object behind.
    for (const [, to] of storage.copy.mock.calls) expect(objects.has(to)).toBe(false);
  });

  it('answers 409 file.completing and leaves the file PENDING when its lease ran out alone', async () => {
    storage.readStart.mockImplementationOnce((key) => {
      now += 61_000;
      return Promise.resolve(objects.get(key) ?? Buffer.of());
    });

    await expect(service.complete(USER, FILE)).rejects.toMatchObject(
      failure(409, 'file.completing'),
    );
    expect(row?.status).toBe('PENDING');
    expect(row?.storageKey).toBe(ORIGINAL);
    // The upload is still there, so the next call claims the file and settles it.
    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });
    expect(served()).toBe(PDF_HEAD);
  });

  it('answers 409 file.not_uploaded without an upload object and frees the file at once', async () => {
    objects.clear();

    await expect(service.complete(USER, FILE)).rejects.toMatchObject(
      failure(409, 'file.not_uploaded'),
    );
    expect(storage.head).not.toHaveBeenCalled();
    expect(repository.releaseCompletion).toHaveBeenCalledWith(FILE, expect.any(Date));
    expect(lease).toBeNull();
    expect(row?.status).toBe('PENDING');
  });

  it('keeps its lease when the store fails, and lets it run out', async () => {
    storage.copy.mockRejectedValueOnce(new Error('S3 down'));

    await expect(service.complete(USER, FILE)).rejects.toThrow('S3 down');
    expect(repository.releaseCompletion).not.toHaveBeenCalled();
    expect(lease).not.toBeNull();
  });

  it('settles even when deleting the upload object fails', async () => {
    storage.remove.mockRejectedValue(new Error('S3 hiccup'));
    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });
  });

  it('rejects content of another type than declared, with 415 file.type_mismatch', async () => {
    store(fileRow({ mime: 'image/png', name: 'cat.png' }));
    objects.set(UPLOAD, EXE_HEAD);
    await expect(service.complete(USER, FILE)).rejects.toMatchObject(
      failure(415, 'file.type_mismatch'),
    );
    expect(repository.settle).toHaveBeenCalledWith(FILE, expect.any(Date), 'REJECTED', 1000);
    expect(row).toMatchObject({ status: 'REJECTED', storageKey: ORIGINAL });
    expect(objects.has(storage.copy.mock.calls[0]?.[1] ?? '')).toBe(false);
  });

  it.each([
    ['a missing file', null],
    ["someone else's file", fileRow({ uploaderId: OTHER })],
  ])('answers 404 for %s', async (_label, stored) => {
    store(stored);
    await expect(service.complete(USER, FILE)).rejects.toMatchObject(
      failure(404, 'file.not_found'),
    );
    expect(repository.claimCompletion).not.toHaveBeenCalled();
    expect(storage.copy).not.toHaveBeenCalled();
  });

  it('returns a READY file again without touching the store', async () => {
    store(fileRow({ status: 'READY' }));
    await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'READY' });
    expect(repository.claimCompletion).not.toHaveBeenCalled();
    expect(storage.copy).not.toHaveBeenCalled();
  });

  it('answers 409 file.rejected for a file rejected earlier', async () => {
    store(fileRow({ status: 'REJECTED' }));
    await expect(service.complete(USER, FILE)).rejects.toMatchObject(failure(409, 'file.rejected'));
  });

  it('rejects an object over 25 MiB by its real size, whatever was declared', async () => {
    storage.head.mockResolvedValue({ size: FILE_MAX_SIZE_BYTES + 1, contentType: undefined });
    await expect(service.complete(USER, FILE)).rejects.toMatchObject(
      failure(413, 'file.too_large'),
    );
    expect(repository.settle).toHaveBeenCalledWith(
      FILE,
      expect.any(Date),
      'REJECTED',
      FILE_MAX_SIZE_BYTES + 1,
    );
  });

  it('rejects an object of another size than declared', async () => {
    storage.head.mockResolvedValue({ size: 999, contentType: 'application/pdf' });
    await expect(service.complete(USER, FILE)).rejects.toMatchObject(
      failure(409, 'file.size_mismatch'),
    );
    expect(repository.settle).toHaveBeenCalledWith(FILE, expect.any(Date), 'REJECTED', 999);
  });

  it('answers 403 once the uploader may no longer write to the channel', async () => {
    access.can.mockResolvedValue(false);
    await expect(service.complete(USER, FILE)).rejects.toBeInstanceOf(ForbiddenException);
    expect(repository.claimCompletion).not.toHaveBeenCalled();
    expect(storage.copy).not.toHaveBeenCalled();
  });

  describe('an image (UL-266)', () => {
    const image = { mime: 'image/png', name: 'cat.png' };

    beforeEach(() => {
      store(fileRow(image));
      objects.set(UPLOAD, PNG_HEAD);
    });

    it('stays PENDING on its checked copy and writes file.uploaded in the same transaction', async () => {
      await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'PENDING' });
      const attempt = storage.copy.mock.calls[0]?.[1];
      expect(repository.completeImage).toHaveBeenCalledWith(
        FILE,
        expect.any(Date),
        attempt,
        1000,
        'image/png',
        expect.any(Function),
      );
      expect(row?.storageKey).toBe(attempt);
      expect(outbox.add).toHaveBeenCalledWith(tx, 'file.uploaded', { fileId: FILE });
      expect(repository.settle).not.toHaveBeenCalled();
    });

    it('returns a completed image as it is, without a second event', async () => {
      store(fileRow({ ...image, completedAt: new Date() }));

      await expect(service.complete(USER, FILE)).resolves.toMatchObject({ status: 'PENDING' });
      expect(storage.copy).not.toHaveBeenCalled();
      expect(repository.completeImage).not.toHaveBeenCalled();
      expect(outbox.add).not.toHaveBeenCalled();
    });

    it('writes no event when its lease ran out, and answers 409 file.completing', async () => {
      storage.readStart.mockImplementationOnce((key) => {
        now += 61_000;
        return Promise.resolve(objects.get(key) ?? Buffer.of());
      });
      await expect(service.complete(USER, FILE)).rejects.toMatchObject(
        failure(409, 'file.completing'),
      );
      expect(outbox.add).not.toHaveBeenCalled();
      expect(row).toMatchObject({ completedAt: null, storageKey: ORIGINAL });
    });

    it('settles a non-image READY at once, with no event', async () => {
      store(fileRow());
      objects.set(UPLOAD, PDF_HEAD);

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
    task: null,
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

describe('links of a support session (UL-894)', () => {
  const FOREIGN_CHANNEL = '00000000-0000-7000-8000-0000000000c2';
  const id = (n: number) => `00000000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
  const image = (n: number, overrides: Partial<DownloadTargetRow> = {}) =>
    attached({ id: id(n), name: 'cat.png', mime: 'image/png', width: 10, ...overrides });
  const NOW = new Date('2026-12-10T10:00:00.000Z');
  const asSupport = <T>(work: () => Promise<T>, endsAt?: Date) =>
    ActorContext.run(work, { id: 'i', adminUserId: 'a', parentSessionId: 's', endsAt });
  const inSeconds = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);
  const lives = () => storage.presignGet.mock.calls.map(([input]) => input.expiresIn);
  /** When each link given out dies: the store counts from the signing date, cut to a second. */
  const ends = () =>
    storage.presignGet.mock.calls.map(([{ signingDate, expiresIn }]) => {
      const from = Math.floor((signingDate?.getTime() ?? Date.now()) / 1000) * 1000;
      return new Date(from + (expiresIn ?? 0) * 1000).toISOString();
    });

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    access.listAllReadableChannelIds.mockResolvedValue([CHANNEL]);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('signs images of messages only: no other type, no task file, no unsent file', async () => {
    const rows = [
      image(1),
      image(2, { mime: 'application/pdf' }),
      image(3, { mime: 'image/svg+xml' }),
      image(4, { message: null, task: { projectId: 'p' } }),
      image(5, { message: null }),
      image(6, { status: 'PENDING' }),
      image(7, { message: { channelId: CHANNEL, deletedAt: NOW } }),
      image(8, { message: { channelId: FOREIGN_CHANNEL, deletedAt: null } }),
    ];
    repository.findDownloadTargets.mockResolvedValue(rows);
    const ids = rows.map((row) => row.id);
    // Each refused item whole: a link left next to `unavailable` must fail here.
    const only = (...signed: string[]) =>
      ids.map((fileId) =>
        signed.includes(fileId)
          ? (expect.objectContaining({ id: fileId, status: 'signed' }) as unknown)
          : { id: fileId, status: 'unavailable' },
      );

    const support = await asSupport(() => service.sign(USER, ids), inSeconds(1800));
    expect(support.files).toEqual(only(id(1)));
    expect(access.can).not.toHaveBeenCalled();
    // The same files for the user themself: the difference is the session.
    expect((await service.sign(USER, ids)).files).toEqual(only(id(1), id(2), id(3), id(4)));
  });

  it.each([
    { left: 1800, life: FILE_SIGN_URL_TTL_SECONDS },
    { left: 90.9, life: 90 },
    { left: 1, life: 1 },
  ])('gives a batch link $life s with $left s of the session left', async ({ left, life }) => {
    repository.findDownloadTargets.mockResolvedValue([image(1)]);
    const { expiresAt } = await asSupport(() => service.sign(USER, [id(1)]), inSeconds(left));
    // The original and both previews.
    expect(lives()).toEqual([life, life, life]);
    expect(expiresAt).toBe(inSeconds(life).toISOString());
  });

  /** The channel check answers only when the term of the links is already set. */
  const slowCheck = (until: number) => {
    access.listAllReadableChannelIds.mockImplementation(async () => {
      await nextTick();
      vi.setSystemTime(inSeconds(until));
      return [CHANNEL];
    });
  };

  it('signs nothing when the session runs out during the check', async () => {
    repository.findDownloadTargets.mockResolvedValue([image(1)]);
    slowCheck(6);
    const { files } = await asSupport(() => service.sign(USER, [id(1)]), inSeconds(5));
    expect(files).toEqual([{ id: id(1), status: 'unavailable' }]);
    expect(storage.presignGet).not.toHaveBeenCalled();
  });

  it('takes back the links signed in time when the session runs out on another file', async () => {
    const slow = image(2, { storageKey: 'slow/original' });
    repository.findDownloadTargets.mockResolvedValue([image(1), slow]);
    storage.presignGet.mockImplementation(async ({ key }) => {
      if (key === slow.storageKey) {
        await nextTick();
        // The first file has all its links by now.
        expect(storage.presignGet).toHaveBeenCalledTimes(4);
        vi.setSystemTime(inSeconds(6));
      }
      return 'https://files.example.test/get';
    });
    const { files } = await asSupport(() => service.sign(USER, [id(1), id(2)]), inSeconds(5));
    expect(files).toEqual([
      { id: id(1), status: 'unavailable' },
      { id: id(2), status: 'unavailable' },
    ]);
  });

  it('keeps every link within the session and the answer when the check and the signing are slow', async () => {
    repository.findDownloadTargets.mockResolvedValue([image(1), image(2)]);
    slowCheck(10.5);
    storage.presignGet.mockImplementation(() => {
      vi.setSystemTime(Date.now() + 3000);
      return Promise.resolve('https://files.example.test/get');
    });
    const end = inSeconds(100.4);
    const { files, expiresAt } = await asSupport(() => service.sign(USER, [id(1), id(2)]), end);
    expect(files.map(({ status }) => status)).toEqual(['signed', 'signed']);
    expect(ends()).toHaveLength(6);
    for (const linkEnd of ends()) {
      expect(Date.parse(linkEnd)).toBeLessThanOrEqual(end.getTime());
      expect(Date.parse(expiresAt)).toBeLessThanOrEqual(Date.parse(linkEnd));
    }
  });

  it('gives no half-signed file when the session runs out while it is signed', async () => {
    repository.findDownloadTargets.mockResolvedValue([image(1)]);
    repository.findDownloadTarget.mockResolvedValue(image(1));
    storage.presignGet.mockImplementation(() => {
      vi.setSystemTime(Date.now() + 3000);
      return Promise.resolve('https://files.example.test/get');
    });
    const { files } = await asSupport(() => service.sign(USER, [id(1)]), inSeconds(5));
    expect(files).toEqual([{ id: id(1), status: 'unavailable' }]);

    vi.setSystemTime(NOW);
    await expect(
      asSupport(() => service.download(USER, id(1)), inSeconds(2)),
    ).rejects.toMatchObject({ response: { code: 'file.download_forbidden' } });
  });

  it('tells exactly when the links die, for the batch and for a download', async () => {
    vi.setSystemTime(inSeconds(0.9));
    repository.findDownloadTargets.mockResolvedValue([image(1)]);
    repository.findDownloadTarget.mockResolvedValue(image(1));
    const batch = await asSupport(() => service.sign(USER, [id(1)]), inSeconds(100));
    expect(ends()).toEqual([batch.expiresAt, batch.expiresAt, batch.expiresAt]);
    storage.presignGet.mockClear();
    const { expiresAt } = await asSupport(() => service.download(USER, id(1)), inSeconds(100));
    expect(ends()).toEqual([expiresAt]);
  });

  it.each([
    { name: 'about to end', endsAt: inSeconds(0.9) },
    { name: 'over', endsAt: inSeconds(-5) },
    { name: 'of an unknown end', endsAt: undefined },
  ])('gives no link at all when the session is $name', async ({ endsAt }) => {
    repository.findDownloadTargets.mockResolvedValue([image(1)]);
    repository.findDownloadTarget.mockResolvedValue(image(1));
    const { files } = await asSupport(() => service.sign(USER, [id(1)]), endsAt);
    expect(files).toEqual([{ id: id(1), status: 'unavailable' }]);
    await expect(asSupport(() => service.download(USER, id(1)), endsAt)).rejects.toMatchObject({
      response: { statusCode: 403, code: 'file.download_forbidden' },
    });
    expect(storage.presignGet).not.toHaveBeenCalled();
  });

  it('cuts a download link to the rest of the session too', async () => {
    repository.findDownloadTarget.mockResolvedValue(image(1));
    await asSupport(() => service.download(USER, id(1)), inSeconds(1800));
    const { expiresAt } = await asSupport(() => service.download(USER, id(1)), inSeconds(30.5));
    expect(lives()).toEqual([FILE_DOWNLOAD_URL_TTL_SECONDS, 30]);
    expect(expiresAt).toBe(inSeconds(30).toISOString());
  });
});

describe('previewKeyOf', () => {
  it('puts a preview next to the original under the file prefix', () => {
    expect(previewKeyOf(`ws/w/ch/c/${FILE}/random`, 'thumb_320')).toBe(
      `ws/w/ch/c/${FILE}/thumb_320.webp`,
    );
  });
});
