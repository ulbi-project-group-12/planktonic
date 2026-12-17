// Upload into a channel (UL-261) against real Postgres and S3: `upload-url` → presigned PUT
// straight to the store → `complete`. Run with `pnpm test:integration`.
//
// The key properties: the server makes the object key; a body of another length than declared
// never lands (the signed Content-Length); `complete` judges the object by its real size in S3,
// over 25 MiB or another size is REJECTED; outsiders get 404 and a reader without the right to
// write gets 403; nobody but the uploader can complete. An image stays PENDING after complete with
// one `file.uploaded` outbox event (UL-266); its worker side is in file-preview.int-spec.ts.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  FILE_MAX_SIZE_BYTES,
  FileDownloadResponse,
  FileResponse,
  MessageResponse,
  UploadUrlResponse,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../src/core/config/env.js';
import { s3SettingsFrom, StorageService } from '../../src/core/storage/storage.service.js';
import { FilesRepository } from '../../src/modules/files/files.repository.js';
import { uploadKeyOf } from '../../src/modules/files/files.service.js';
import { authorization, createChannel } from './support/http.js';
import { useStand } from './support/stand.js';
import { ensureBucket } from './support/storage.js';

const stand = useStand({ instances: ['test-api-1'], realtime: false });

let bucketReady: Promise<void> | undefined;

function app(): INestApplication {
  const instance = stand.apps[0];
  if (!instance) throw new Error('the stand has no api instance');
  return instance;
}

async function ready(): Promise<INestApplication> {
  const api = app();
  bucketReady ??= ensureBucket(s3SettingsFrom(api.get(ConfigService<Env, true>)));
  await bucketReady;
  return api;
}

async function post(path: string, body: unknown, userId?: string): Promise<Response> {
  const api = app();
  return fetch(`${await api.getUrl()}/api${path}`, {
    method: 'POST',
    headers: {
      authorization: await authorization(api, userId),
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function uploadUrl(channelId: string, size: number, userId?: string) {
  return post(
    '/files/upload-url',
    { channelId, name: 'отчёт.txt', size, mime: 'text/plain' },
    userId,
  );
}

function complete(fileId: string, userId?: string) {
  return post(`/files/${fileId}/complete`, undefined, userId);
}

async function createUser() {
  return stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'other',
      email: `other-${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
  });
}

async function storageKeyOf(fileId: string): Promise<string> {
  const row = await stand.prisma.file.findUniqueOrThrow({ where: { id: fileId } });
  return row.storageKey;
}

/** Where the presigned PUT of the file writes (uploadKeyOf), not the key it is served from. */
async function uploadObjectOf(fileId: string): Promise<string> {
  return uploadKeyOf(await storageKeyOf(fileId));
}

describe('POST /files/upload-url → PUT → POST /files/:id/complete', () => {
  it('uploads straight to S3 and settles the file READY', async () => {
    const api = await ready();
    const channelId = await createChannel(stand.prisma);
    const body = 'hello, files';

    const created = await uploadUrl(channelId, Buffer.byteLength(body));
    expect(created.status).toBe(201);
    const issued = UploadUrlResponse.parse(await created.json());
    expect(issued.file).toMatchObject({ channelId, status: 'PENDING', name: 'отчёт.txt' });
    expect(issued.uploadHeaders).toEqual({ 'Content-Type': 'text/plain' });

    const row = await stand.prisma.file.findUniqueOrThrow({ where: { id: issued.file.id } });
    expect(row.storageKey).toMatch(
      new RegExp(`^ws/${row.workspaceId}/ch/${channelId}/${row.id}/[A-Za-z0-9_-]+$`),
    );
    expect(issued.uploadUrl).not.toContain('%D0%BE'); // the user's name is not in the key

    const put = await fetch(issued.uploadUrl, {
      method: 'PUT',
      headers: issued.uploadHeaders,
      body,
    });
    expect(put.status).toBe(200);

    const done = await complete(issued.file.id);
    expect(done.status).toBe(200);
    expect(FileResponse.parse(await done.json())).toMatchObject({
      id: issued.file.id,
      status: 'READY',
      size: Buffer.byteLength(body),
    });
    // Served from the copy this complete checked, under a key of its own; the upload is gone.
    const settled = await stand.prisma.file.findUniqueOrThrow({ where: { id: issued.file.id } });
    expect(settled.storageKey).not.toBe(row.storageKey);
    expect(settled.storageKey).toMatch(
      new RegExp(`^ws/${row.workspaceId}/ch/${channelId}/${row.id}/[A-Za-z0-9_-]+$`),
    );
    expect(settled.completingUntil).toBeNull();
    const storage = api.get(StorageService);
    expect((await storage.read(settled.storageKey)).toString()).toBe(body);
    expect(await storage.head(uploadKeyOf(row.storageKey))).toBeNull();
    // Completing again returns the same READY file.
    expect((await complete(issued.file.id)).status).toBe(200);
  });

  it('serves the bytes complete checked, not ones PUT again with the same link afterwards', async () => {
    const api = await ready();
    const channelId = await createChannel(stand.prisma);
    const original = 'hello, original!';
    const swapped = '<script>evil</s>';
    expect(Buffer.byteLength(swapped)).toBe(Buffer.byteLength(original));

    const issued = UploadUrlResponse.parse(
      await (await uploadUrl(channelId, Buffer.byteLength(original))).json(),
    );
    const put = (body: string) =>
      fetch(issued.uploadUrl, { method: 'PUT', headers: issued.uploadHeaders, body });
    expect((await put(original)).status).toBe(200);
    expect((await complete(issued.file.id)).status).toBe(200);

    // The link is still valid (FILE_UPLOAD_URL_TTL_SECONDS): it only ever reaches the upload key.
    expect((await put(swapped)).status).toBe(200);
    const storage = api.get(StorageService);
    const servedKey = await storageKeyOf(issued.file.id);
    expect((await storage.read(servedKey)).toString()).toBe(original);

    const sent = await post(`/channels/${channelId}/messages`, {
      clientMsgId: randomUUIDv7(),
      body: '',
      attachmentIds: [issued.file.id],
    });
    expect(sent.status).toBe(201);
    MessageResponse.parse(await sent.json());
    const response = await fetch(`${await api.getUrl()}/api/files/${issued.file.id}/download`, {
      headers: { authorization: await authorization(api) },
    });
    expect(response.status).toBe(200);
    const link = FileDownloadResponse.parse(await response.json());
    expect(new URL(link.url).pathname).not.toContain('uploads');
    expect(await (await fetch(link.url)).text()).toBe(original);
  });

  it('refuses a declared size over 25 MiB before anything is stored', async () => {
    await ready();
    const channelId = await createChannel(stand.prisma);
    const response = await uploadUrl(channelId, FILE_MAX_SIZE_BYTES + 1);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: 'file.too_large' });
    expect(await stand.prisma.file.count()).toBe(0);
  });

  it('never stores a body of another length than the declared one', async () => {
    await ready();
    const channelId = await createChannel(stand.prisma);
    const issued = UploadUrlResponse.parse(await (await uploadUrl(channelId, 5)).json());

    const put = await fetch(issued.uploadUrl, {
      method: 'PUT',
      headers: issued.uploadHeaders,
      body: 'a body much longer than five bytes',
    });
    expect(put.status).toBe(403);
    await put.body?.cancel();

    const done = await complete(issued.file.id);
    expect(done.status).toBe(409);
    expect(await done.json()).toMatchObject({ code: 'file.not_uploaded' });
    const row = await stand.prisma.file.findUniqueOrThrow({ where: { id: issued.file.id } });
    expect(row.status).toBe('PENDING');
  });

  it('rejects on complete by the real size in S3: another size than declared', async () => {
    const api = await ready();
    const channelId = await createChannel(stand.prisma);
    const issued = UploadUrlResponse.parse(await (await uploadUrl(channelId, 10)).json());
    // Written past the presigned link, as a store that ignored the signed length would allow.
    await api
      .get(StorageService)
      .write(await uploadObjectOf(issued.file.id), new Uint8Array(7), 'text/plain');

    const done = await complete(issued.file.id);
    expect(done.status).toBe(409);
    expect(await done.json()).toMatchObject({ code: 'file.size_mismatch' });
    const row = await stand.prisma.file.findUniqueOrThrow({ where: { id: issued.file.id } });
    expect(row).toMatchObject({ status: 'REJECTED', size: 7 });
    expect((await complete(issued.file.id)).status).toBe(409);
  });

  it('rejects on complete by the real size in S3: over 25 MiB', async () => {
    const api = await ready();
    const channelId = await createChannel(stand.prisma);
    const issued = UploadUrlResponse.parse(await (await uploadUrl(channelId, 10)).json());
    await api
      .get(StorageService)
      .write(
        await uploadObjectOf(issued.file.id),
        new Uint8Array(FILE_MAX_SIZE_BYTES + 1),
        'text/plain',
      );

    const done = await complete(issued.file.id);
    expect(done.status).toBe(413);
    expect(await done.json()).toMatchObject({ code: 'file.too_large' });
    const row = await stand.prisma.file.findUniqueOrThrow({ where: { id: issued.file.id } });
    expect(row.status).toBe('REJECTED');
  });
});

describe('content type (UL-262)', () => {
  it('refuses a type outside the allowed list on upload-url', async () => {
    await ready();
    const channelId = await createChannel(stand.prisma);
    const response = await post('/files/upload-url', {
      channelId,
      name: 'logo.svg',
      size: 100,
      mime: 'image/svg+xml',
    });
    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({ code: 'file.type_not_allowed' });
    expect(await stand.prisma.file.count()).toBe(0);
  });

  it('rejects an executable uploaded as cat.png on complete', async () => {
    await ready();
    const channelId = await createChannel(stand.prisma);
    const exe = Buffer.alloc(256);
    exe.write('MZ', 0, 'latin1');
    exe.writeUInt32LE(0x80, 0x3c);
    exe.write('PE\0\0', 0x80, 'latin1');
    const created = await post('/files/upload-url', {
      channelId,
      name: 'cat.png',
      size: exe.byteLength,
      mime: 'image/png',
    });
    const issued = UploadUrlResponse.parse(await created.json());
    const put = await fetch(issued.uploadUrl, {
      method: 'PUT',
      headers: issued.uploadHeaders,
      body: exe,
    });
    expect(put.status).toBe(200);

    const done = await complete(issued.file.id);
    expect(done.status).toBe(415);
    expect(await done.json()).toMatchObject({ code: 'file.type_mismatch' });
    const row = await stand.prisma.file.findUniqueOrThrow({ where: { id: issued.file.id } });
    expect(row.status).toBe('REJECTED');
  });

  it('records the type the server detected', async () => {
    await ready();
    const channelId = await createChannel(stand.prisma);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
    const created = await post('/files/upload-url', {
      channelId,
      name: 'photo.jpg',
      size: jpeg.byteLength,
      mime: 'image/jpg',
    });
    const issued = UploadUrlResponse.parse(await created.json());
    expect(issued.uploadHeaders).toEqual({ 'Content-Type': 'image/jpeg' });
    await (
      await fetch(issued.uploadUrl, { method: 'PUT', headers: issued.uploadHeaders, body: jpeg })
    ).body?.cancel();

    const done = await complete(issued.file.id);
    expect(done.status).toBe(200);
    // An image waits for the worker's previews (UL-266), with its detected type recorded.
    expect(await done.json()).toMatchObject({ status: 'PENDING', mime: 'image/jpeg' });
  });

  it('leaves an image PENDING with exactly one file.uploaded event, however often completed', async () => {
    await ready();
    const channelId = await createChannel(stand.prisma);
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    const created = await post('/files/upload-url', {
      channelId,
      name: 'dot.png',
      size: png.byteLength,
      mime: 'image/png',
    });
    const issued = UploadUrlResponse.parse(await created.json());
    const put = await fetch(issued.uploadUrl, {
      method: 'PUT',
      headers: issued.uploadHeaders,
      body: png,
    });
    expect(put.ok).toBe(true);
    await put.body?.cancel();

    // Two overlapping calls: whichever claims the file settles it; the other either finds it
    // completed (200) or still claimed and answers the documented 409 file.completing (UL-261).
    const overlapping = await Promise.all([complete(issued.file.id), complete(issued.file.id)]);
    const answers = await Promise.all(
      overlapping.map(async (done) => ({ status: done.status, body: await done.json() })),
    );
    expect(answers.filter((a) => a.status === 200).length).toBeGreaterThanOrEqual(1);
    for (const answer of answers) {
      if (answer.status === 200) expect(answer.body).toMatchObject({ status: 'PENDING' });
      else expect(answer).toMatchObject({ status: 409, body: { code: 'file.completing' } });
    }
    // However often it is completed afterwards, one at a time: the same 200, nothing new queued.
    for (let i = 0; i < 3; i += 1) {
      const again = await complete(issued.file.id);
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ id: issued.file.id, status: 'PENDING' });
    }

    const row = await stand.prisma.file.findUniqueOrThrow({ where: { id: issued.file.id } });
    expect(row).toMatchObject({ status: 'PENDING', mime: 'image/png' });
    expect(row.completedAt).not.toBeNull();
    const events = await stand.prisma.outbox.findMany({ where: { type: 'file.uploaded' } });
    expect(
      events.filter((e) => (e.payload as { fileId?: string }).fileId === issued.file.id),
    ).toHaveLength(1);
  });
});

describe('access', () => {
  it('answers 404 to someone outside the workspace, as for a missing channel', async () => {
    await ready();
    const channelId = await createChannel(stand.prisma);
    const outsider = await createUser();
    const response = await uploadUrl(channelId, 10, outsider.id);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'channel.not_found' });
  });

  it('answers 403 to a reader who may not write: an archived channel', async () => {
    await ready();
    const channelId = await createChannel(stand.prisma);
    await stand.prisma.channel.update({
      where: { id: channelId },
      data: { archivedAt: new Date() },
    });
    const response = await uploadUrl(channelId, 10);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'file.upload_forbidden' });
    expect(await stand.prisma.file.count()).toBe(0);
  });

  it("answers 404 to anyone completing someone else's file", async () => {
    await ready();
    const channelId = await createChannel(stand.prisma);
    const issued = UploadUrlResponse.parse(await (await uploadUrl(channelId, 3)).json());
    const other = await createUser();
    const response = await complete(issued.file.id, other.id);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'file.not_found' });
  });
});

describe('the complete lease (UL-261)', () => {
  async function pendingFile(): Promise<string> {
    await ready();
    const channelId = await createChannel(stand.prisma);
    const issued = UploadUrlResponse.parse(await (await uploadUrl(channelId, 5)).json());
    return issued.file.id;
  }

  async function leaseOf(fileId: string): Promise<Date | null> {
    const row = await stand.prisma.file.findUniqueOrThrow({ where: { id: fileId } });
    return row.completingUntil;
  }

  it('lets one call claim a file, fences the settle by the lease and clears it', async () => {
    const files = app().get(FilesRepository);
    const id = await pendingFile();

    const first = await files.claimCompletion(id);
    expect(first).toBeInstanceOf(Date);
    expect(await files.claimCompletion(id)).toBeNull();

    // The lease ran out: the holder settles nothing, and another call claims the file anew.
    await stand.prisma.file.update({
      where: { id },
      data: { completingUntil: new Date(Date.now() - 1000) },
    });
    if (first === null) throw new Error('no lease');
    expect(await files.settle(id, first, 'READY', 5, 'text/plain')).toBe(false);
    const second = await files.claimCompletion(id);
    if (second === null) throw new Error('the run-out lease was not taken over');
    expect(await files.settle(id, first, 'READY', 5, 'text/plain')).toBe(false);
    expect(
      await files.completeImage(id, first, 'never-served', 5, 'image/png', () => Promise.resolve()),
    ).toBe(false);

    expect(await files.settle(id, second, 'READY', 5, 'text/plain')).toBe(true);
    const settled = await stand.prisma.file.findUniqueOrThrow({ where: { id } });
    expect(settled).toMatchObject({ status: 'READY', size: 5, mime: 'text/plain' });
    expect(settled.completingUntil).toBeNull();
    expect(settled.completedAt).not.toBeNull();
    expect(await files.claimCompletion(id)).toBeNull();
  });

  it('frees a claim given up without a settle, and only the caller own one', async () => {
    const files = app().get(FilesRepository);
    const id = await pendingFile();
    const lease = await files.claimCompletion(id);
    if (lease === null) throw new Error('no lease');

    await files.releaseCompletion(id, new Date(lease.getTime() + 1));
    expect(await leaseOf(id)).toEqual(lease);
    await files.releaseCompletion(id, lease);
    expect(await leaseOf(id)).toBeNull();
    expect(await files.claimCompletion(id)).toBeInstanceOf(Date);
  });

  it('answers 409 file.completing over HTTP while another call holds the file', async () => {
    const id = await pendingFile();
    await stand.prisma.file.update({
      where: { id },
      data: { completingUntil: new Date(Date.now() + 30_000) },
    });

    const response = await complete(id);
    expect(response.status).toBe(409);
    expect(((await response.json()) as { code: string }).code).toBe('file.completing');
    expect((await stand.prisma.file.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
  });
});
