// Batch links for the feed (UL-265) against real Postgres and S3. Run with
// `pnpm test:integration`.
//
// The key properties: a mixed list of the caller's readable files and foreign ones gets links for
// the readable ones only, `unavailable` for the rest (no hint whether a foreign id exists); the
// number of database look-ups does not grow with the number of ids; the list is capped by
// FILE_SIGN_MAX_IDS; the links live about ten minutes and really serve the bytes.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FILE_SIGN_MAX_IDS, MessageResponse, SignFilesResponse } from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import { AccessService } from '../../src/core/access/access.service.js';
import type { Env } from '../../src/core/config/env.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { s3SettingsFrom, StorageService } from '../../src/core/storage/storage.service.js';
import { FilesRepository } from '../../src/modules/files/files.repository.js';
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

async function sign(ids: string[], userId?: string): Promise<Response> {
  const api = app();
  return fetch(`${await api.getUrl()}/api/files/sign`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: await authorization(api, userId),
    },
    body: JSON.stringify({ ids }),
  });
}

async function signed(ids: string[], userId?: string): Promise<SignFilesResponse> {
  const response = await sign(ids, userId);
  expect(response.status).toBe(200);
  return SignFilesResponse.parse(await response.json());
}

/** A user who may read the channel: a member of its workspace and project. */
async function createMember(channelId: string) {
  const user = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'member',
      email: `member-${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
  });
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

/** READY files with their bytes in the bucket, attached to one message of the channel. */
async function attachedFiles(
  channelId: string,
  count: number,
  file: { mime: string; body: string } = { mime: 'text/plain', body: 'hello' },
): Promise<string[]> {
  const api = await ready();
  const channel = await stand.prisma.channel.findUniqueOrThrow({ where: { id: channelId } });
  const bytes = new TextEncoder().encode(file.body);
  const ids: string[] = [];
  for (let n = 0; n < count; n += 1) {
    const id = randomUUIDv7();
    const storageKey = `ws/${channel.workspaceId}/ch/${channelId}/${id}/${randomUUID()}`;
    await api.get(StorageService).write(storageKey, bytes, file.mime);
    await stand.prisma.file.create({
      data: {
        id,
        workspaceId: channel.workspaceId,
        channelId,
        uploaderId: DEFAULT_AUTHOR_ID,
        storageKey,
        name: `file-${String(n)}.txt`,
        size: bytes.byteLength,
        mime: file.mime,
        status: 'READY',
      },
    });
    ids.push(id);
  }
  // Attached the way the composer does it, ten files per message at most (UL-263).
  for (let start = 0; start < ids.length; start += 10) {
    const response = await fetch(`${await api.getUrl()}/api/channels/${channelId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: await authorization(api) },
      body: JSON.stringify({
        clientMsgId: randomUUIDv7(),
        body: '',
        attachmentIds: ids.slice(start, start + 10),
      }),
    });
    expect(response.status).toBe(201);
    MessageResponse.parse(await response.json());
  }
  return ids;
}

/**
 * A READY file attached to a task (UL-286), owned by the default author who is a member of the
 * task's project: the other branch of the batch's access rule.
 */
async function attachedTaskFile(): Promise<{ fileId: string; projectId: string }> {
  const api = await ready();
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const slug = `sign-${unique}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          taskSeq: 1,
          members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
          boardColumns: { create: [...BASE_BOARD_COLUMNS] },
        },
      },
    },
    include: { projects: { include: { boardColumns: true } } },
  });
  const project = workspace.projects[0]!;
  const todo = project.boardColumns.find((column) => column.category === 'TODO')!;
  const task = await stand.prisma.task.create({
    data: {
      projectId: project.id,
      number: 1,
      title: 'Sign me',
      authorId: DEFAULT_AUTHOR_ID,
      columnId: todo.id,
      position: 'a0',
    },
  });
  const fileId = randomUUIDv7();
  const storageKey = `ws/${workspace.id}/task/${task.id}/${fileId}/${randomUUID()}`;
  const bytes = new TextEncoder().encode('task file');
  await api.get(StorageService).write(storageKey, bytes, 'text/plain');
  await stand.prisma.file.create({
    data: {
      id: fileId,
      workspaceId: workspace.id,
      taskId: task.id,
      uploaderId: DEFAULT_AUTHOR_ID,
      storageKey,
      name: 'task.txt',
      size: bytes.byteLength,
      mime: 'text/plain',
      status: 'READY',
    },
  });
  await stand.prisma.attachment.create({ data: { fileId, taskId: task.id } });
  return { fileId, projectId: project.id };
}

describe('POST /files/sign', () => {
  it('signs a mixed list: links for readable files, unavailable for foreign and unknown ones', async () => {
    const mine = await createChannel(stand.prisma);
    const foreign = await createChannel(stand.prisma);
    const member = await createMember(mine);
    const [readable] = await attachedFiles(mine, 1, { mime: 'text/plain', body: 'mine' });
    const [stranger] = await attachedFiles(foreign, 1);
    const unknown = randomUUIDv7();
    if (readable === undefined || stranger === undefined) throw new Error('no files');
    const before = Date.now();

    const result = await signed([stranger, readable, unknown], member.id);

    expect(result.files.map((file) => [file.id, file.status])).toEqual([
      [stranger, 'unavailable'],
      [readable, 'signed'],
      [unknown, 'unavailable'],
    ]);
    // A foreign file and a missing one look exactly alike.
    expect(result.files[0]).toEqual({ id: stranger, status: 'unavailable' });
    expect(result.files[2]).toEqual({ id: unknown, status: 'unavailable' });

    const link = result.files[1];
    if (link?.status !== 'signed') throw new Error('the readable file was not signed');
    expect(link.thumbUrl).toBeNull();
    expect(Number(new URL(link.url).searchParams.get('X-Amz-Expires'))).toBe(600);
    expect(new Date(result.expiresAt).getTime() - before).toBeGreaterThanOrEqual(590_000);
    const object = await fetch(link.url);
    expect(object.status).toBe(200);
    expect(await object.text()).toBe('mine');
  });

  it('gives a raster image a thumb and a preview link (the original until UL-266 made them)', async () => {
    const channelId = await createChannel(stand.prisma);
    const [image] = await attachedFiles(channelId, 1, { mime: 'image/png', body: '\u0089PNG' });
    if (image === undefined) throw new Error('no file');

    const [file] = (await signed([image])).files;
    if (file?.status !== 'signed') throw new Error('the image was not signed');
    expect(file.thumbUrl).not.toBeNull();
    expect(file.previewUrl).not.toBeNull();
  });

  it('looks the files and the rights up the same number of times for 1 id and for 30', async () => {
    const channelId = await createChannel(stand.prisma);
    const ids = await attachedFiles(channelId, 30);
    const api = app();
    const files = vi.spyOn(api.get(FilesRepository), 'findDownloadTargets');
    const one = vi.spyOn(api.get(FilesRepository), 'findDownloadTarget');
    const readable = vi.spyOn(api.get(AccessService), 'listAllReadableChannelIds');
    const can = vi.spyOn(api.get(AccessService), 'can');
    try {
      const counts: number[][] = [];
      for (const batch of [ids.slice(0, 1), ids]) {
        files.mockClear();
        readable.mockClear();
        const result = await signed(batch);
        expect(result.files.every((file) => file.status === 'signed')).toBe(true);
        counts.push([files.mock.calls.length, readable.mock.calls.length]);
      }
      expect(counts).toEqual([
        [1, 1],
        [1, 1],
      ]);
      expect(one).not.toHaveBeenCalled();
      expect(can).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('does not read the channel list for a batch of task files only (UL-765)', async () => {
    const { fileId } = await attachedTaskFile();
    const api = app();
    const readable = vi.spyOn(api.get(AccessService), 'listAllReadableChannelIds');
    try {
      const result = await signed([fileId]);
      expect(result.files[0]?.status).toBe('signed');
      expect(readable).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("keeps the rest of the batch when one element's access check throws (UL-765)", async () => {
    const channelId = await createChannel(stand.prisma);
    const [readable] = await attachedFiles(channelId, 1, { mime: 'text/plain', body: 'mine' });
    const { fileId } = await attachedTaskFile();
    if (readable === undefined) throw new Error('no files');
    const api = app();
    // The project check of the task file drops its database connection, say; the channel file
    // of the same batch must keep its link rather than share the 500.
    vi.spyOn(api.get(AccessService), 'can').mockImplementation((user, permission) => {
      if (permission === 'project.task.read') throw new Error('database hiccup');
      return Promise.resolve(false);
    });
    try {
      const result = await signed([readable, fileId]);
      expect(result.files.map((file) => [file.id, file.status])).toEqual([
        [readable, 'signed'],
        [fileId, 'unavailable'],
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('keeps the task files of the batch when the channel look-up throws (UL-765)', async () => {
    const channelId = await createChannel(stand.prisma);
    const [message] = await attachedFiles(channelId, 1, { mime: 'text/plain', body: 'mine' });
    const { fileId } = await attachedTaskFile();
    if (message === undefined) throw new Error('no files');
    const api = app();
    vi.spyOn(api.get(AccessService), 'listAllReadableChannelIds').mockRejectedValue(
      new Error('database hiccup'),
    );
    try {
      const result = await signed([message, fileId]);
      expect(result.files.map((file) => [file.id, file.status])).toEqual([
        [message, 'unavailable'],
        [fileId, 'signed'],
      ]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it(`refuses more than ${String(FILE_SIGN_MAX_IDS)} ids, an empty list and a malformed id`, async () => {
    const tooMany = Array.from({ length: FILE_SIGN_MAX_IDS + 1 }, () => randomUUIDv7());
    expect((await sign(tooMany)).status).toBe(400);
    expect((await sign([])).status).toBe(400);
    expect((await sign(['not-a-uuid'])).status).toBe(400);
  });
});
