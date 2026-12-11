// Download of an attached file (UL-264) against real Postgres and S3. Run with
// `pnpm test:integration`.
//
// The key properties: every download checks that the caller may read the channel of the file's
// message (an outsider gets 403, a member a link); the link lives at most 5 minutes; raster
// images may open inline, anything else, SVG included, comes as an attachment; a file that is not
// attached to a live message is 404 even to its uploader.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FileDownloadResponse, MessageResponse } from '@app/contracts';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../src/core/config/env.js';
import { s3SettingsFrom, StorageService } from '../../src/core/storage/storage.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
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

async function download(fileId: string, userId?: string, query = ''): Promise<Response> {
  const api = app();
  return fetch(`${await api.getUrl()}/api/files/${fileId}/download${query}`, {
    headers: { authorization: await authorization(api, userId) },
  });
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

/** A user who may read the channel: a member of its workspace and project. */
async function createMember(channelId: string) {
  const user = await createUser();
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  await stand.prisma.workspaceMember.create({
    data: { userId: user.id, workspaceId: channel.workspaceId, role: 'MEMBER' },
  });
  if (channel.projectId !== null) {
    await stand.prisma.projectMember.create({
      data: { userId: user.id, projectId: channel.projectId, role: 'MEMBER' },
    });
  }
  return user;
}

/**
 * A READY file whose bytes are in the bucket, attached to a message of the channel unless
 * `attached` is false.
 */
async function storedFile(
  channelId: string,
  file: { name: string; mime: string; body: string; attached?: boolean },
) {
  const api = await ready();
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  const id = randomUUIDv7();
  const storageKey = `ws/${channel.workspaceId}/ch/${channelId}/${id}/${randomUUID()}`;
  const bytes = new TextEncoder().encode(file.body);
  await api.get(StorageService).write(storageKey, bytes, file.mime);
  await stand.prisma.file.create({
    data: {
      id,
      workspaceId: channel.workspaceId,
      channelId,
      uploaderId: DEFAULT_AUTHOR_ID,
      storageKey,
      name: file.name,
      size: bytes.byteLength,
      mime: file.mime,
      status: 'READY',
    },
  });
  if (file.attached === false) return { id, messageId: null };

  // Attached the way the composer does it: a send with the file's id (UL-263).
  const response = await fetch(`${await api.getUrl()}/api/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: await authorization(api) },
    body: JSON.stringify({ clientMsgId: randomUUIDv7(), body: '', attachmentIds: [id] }),
  });
  expect(response.status).toBe(201);
  const message = MessageResponse.parse(await response.json());
  return { id, messageId: message.id };
}

async function linkOf(response: Response): Promise<FileDownloadResponse> {
  expect(response.status).toBe(200);
  return FileDownloadResponse.parse(await response.json());
}

describe('GET /files/:fileId/download', () => {
  it('gives a member a short link that downloads the file as an attachment', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await storedFile(channelId, {
      name: 'отчёт.txt',
      mime: 'text/plain',
      body: 'hello, files',
    });
    const member = await createMember(channelId);
    const before = Date.now();

    const link = await linkOf(await download(file.id, member.id));

    expect(new Date(link.expiresAt).getTime() - before).toBeLessThanOrEqual(5 * 60 * 1000 + 1000);
    const url = new URL(link.url);
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(300);

    const object = await fetch(link.url);
    expect(object.status).toBe(200);
    expect(await object.text()).toBe('hello, files');
    expect(object.headers.get('content-disposition')).toMatch(/^attachment;/);
    expect(object.headers.get('content-disposition')).toContain(
      `filename*=UTF-8''${encodeURIComponent('отчёт.txt')}`,
    );
    expect(object.headers.get('content-type')).toBe('text/plain');
  });

  it('answers 403 file.download_forbidden to an outsider and signs nothing', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await storedFile(channelId, { name: 'a.txt', mime: 'text/plain', body: 'x' });
    const outsider = await createUser();

    const response = await download(file.id, outsider.id);
    expect(response.status).toBe(403);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ code: 'file.download_forbidden' });
    expect(JSON.stringify(body)).not.toContain('X-Amz');
  });

  it('lets a raster image open inline', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await storedFile(channelId, {
      name: 'cat.png',
      mime: 'image/png',
      body: '\u0089PNG',
    });

    const link = await linkOf(await download(file.id));
    const object = await fetch(link.url);
    expect(object.status).toBe(200);
    expect(object.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(object.headers.get('content-type')).toBe('image/png');
  });

  it('sends a raster image as an attachment with ?as=attachment (UL-269)', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await storedFile(channelId, {
      name: 'cat.png',
      mime: 'image/png',
      body: '\u0089PNG',
    });

    const link = await linkOf(await download(file.id, undefined, '?as=attachment'));
    const object = await fetch(link.url);
    expect(object.status).toBe(200);
    expect(object.headers.get('content-disposition')).toMatch(/^attachment;/);

    expect((await download(file.id, undefined, '?as=inline')).status).toBe(400);
  });

  it('sends an SVG as an attachment, never inline', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await storedFile(channelId, {
      name: 'logo.svg',
      mime: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    });

    const link = await linkOf(await download(file.id));
    const object = await fetch(link.url);
    expect(object.status).toBe(200);
    expect(object.headers.get('content-disposition')).toMatch(/^attachment;/);
  });

  it('answers 404 for a file that is not attached, even to its uploader', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await storedFile(channelId, {
      name: 'draft.txt',
      mime: 'text/plain',
      body: 'draft',
      attached: false,
    });

    const response = await download(file.id, DEFAULT_AUTHOR_ID);
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: 'file.not_found' });
  });

  it('answers 404 once the message is deleted', async () => {
    const channelId = await createChannel(stand.prisma);
    const file = await storedFile(channelId, { name: 'a.txt', mime: 'text/plain', body: 'x' });
    await stand.prisma.message.update({
      where: { id: file.messageId ?? '' },
      data: { deletedAt: new Date() },
    });

    const response = await download(file.id);
    expect(response.status).toBe(404);
  });

  it('answers 404 for an unknown file and 400 for a malformed id', async () => {
    expect((await download(randomUUIDv7())).status).toBe(404);
    expect((await download('not-a-uuid')).status).toBe(400);
  });
});
