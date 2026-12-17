// Files of a task (UL-286) against real Postgres and S3: upload for a task, attach, download
// with the two-branch access rule, detach. Run with `pnpm test:integration`.
//
// The key properties: only a project member may upload for, attach, download or detach a task's
// file — a workspace member outside the project gets 403 on download (and 404 on upload, no
// existence leak); a file uploaded for one task cannot be attached to another; attach is
// idempotent; detach drops only the attachment and the file can be attached again.
import { randomUUID, randomUUIDv7 } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  FileDownloadResponse,
  FILE_MAX_SIZE_BYTES,
  SignFilesResponse,
  TaskFileSchema,
  TaskResponseSchema,
  UploadUrlResponse,
} from '@app/contracts';
import { describe, expect, it } from 'vitest';
import type { Env } from '../../src/core/config/env.js';
import { BASE_BOARD_COLUMNS } from '../../src/core/prisma/base-board-columns.js';
import { s3SettingsFrom } from '../../src/core/storage/storage.service.js';
import { DEFAULT_AUTHOR_ID } from '../../src/modules/messages/default-author.js';
import { authorization } from './support/http.js';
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

/** A workspace with project WEB, its tasks WEB-1 and WEB-2, joined by the default author. */
async function fixture() {
  const unique = randomUUID().replaceAll('-', '').slice(0, 12);
  const slug = `it-${unique}`;
  const workspace = await stand.prisma.workspace.create({
    data: {
      name: slug,
      slug,
      members: { create: { userId: DEFAULT_AUTHOR_ID, role: 'MEMBER' } },
      projects: {
        create: {
          key: 'WEB',
          name: 'Website',
          taskSeq: 2,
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
      title: 'Files task',
      authorId: DEFAULT_AUTHOR_ID,
      columnId: todo.id,
      position: 'a0',
    },
  });
  const other = await stand.prisma.task.create({
    data: {
      projectId: project.id,
      number: 2,
      title: 'Other task',
      authorId: DEFAULT_AUTHOR_ID,
      columnId: todo.id,
      position: 'a1',
    },
  });
  return { workspace, project, task, other, slug };
}

/** A workspace member who is not in the project: the outsider of the access tests. */
async function createOutsider(workspaceId: string) {
  const user = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'outsider',
      email: `outsider-${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId, userId: user.id, role: 'MEMBER' },
  });
  return user;
}

/** A second project member, to prove that even a member cannot attach another member's upload. */
async function createMember(workspaceId: string, projectId: string) {
  const user = await stand.prisma.user.create({
    data: {
      emailVerifiedAt: new Date(),
      name: 'member2',
      email: `member2-${randomUUID()}@users.invalid`,
      passwordHash: '!',
    },
  });
  await stand.prisma.workspaceMember.create({
    data: { workspaceId, userId: user.id, role: 'MEMBER' },
  });
  await stand.prisma.projectMember.create({ data: { projectId, userId: user.id, role: 'MEMBER' } });
  return user;
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  userId = DEFAULT_AUTHOR_ID,
): Promise<Response> {
  const api = app();
  return fetch(`${await api.getUrl()}/api${path}`, {
    method,
    headers: {
      authorization: await authorization(api, userId),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const filesPath = (slug: string, taskKey = 'WEB-1') =>
  `/workspaces/${slug}/projects/WEB/tasks/${taskKey}/files`;

/** Uploads the bytes of a text file for the task and settles it READY. */
async function uploadReadyFile(
  taskId: string,
  userId = DEFAULT_AUTHOR_ID,
  content = 'task file body',
): Promise<string> {
  const created = await call(
    'POST',
    '/files/upload-url',
    { taskId, name: 'notes.txt', size: Buffer.byteLength(content), mime: 'text/plain' },
    userId,
  );
  expect(created.status).toBe(201);
  const issued = UploadUrlResponse.parse(await created.json());
  const put = await fetch(issued.uploadUrl, {
    method: 'PUT',
    headers: issued.uploadHeaders,
    body: content,
  });
  expect(put.status).toBe(200);
  const completed = await call('POST', `/files/${issued.file.id}/complete`, undefined, userId);
  expect(completed.status).toBe(200);
  return issued.file.id;
}

describe('task files (UL-286)', () => {
  it('uploads a file for a task, attaches it and lists it in the task answer', async () => {
    await ready();
    const { task, slug } = await fixture();

    const fileId = await uploadReadyFile(task.id);
    const attached = await call('POST', filesPath(slug), { fileId });
    expect(attached.status).toBe(201);
    const file = TaskFileSchema.parse(await attached.json());
    expect(file).toMatchObject({ id: fileId, name: 'notes.txt', status: 'READY' });

    const response = await call('GET', `/workspaces/${slug}/projects/WEB/tasks/WEB-1`);
    expect(response.status).toBe(200);
    const detail = TaskResponseSchema.parse(await response.json());
    expect(detail.files?.map((f) => f.id)).toEqual([fileId]);
  });

  it('lets a project member download a task file and refuses an outsider with 403', async () => {
    await ready();
    const { workspace, task, slug } = await fixture();
    const fileId = await uploadReadyFile(task.id);
    expect((await call('POST', filesPath(slug), { fileId })).status).toBe(201);

    const download = await call('GET', `/files/${fileId}/download`);
    expect(download.status).toBe(200);
    const link = FileDownloadResponse.parse(await download.json());
    expect(link.url).toContain('http');

    const outsider = await createOutsider(workspace.id);
    const forbidden = await call('GET', `/files/${fileId}/download`, undefined, outsider.id);
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ code: 'file.download_forbidden' });
  });

  it('signs a task file for a project member and reports it unavailable to an outsider', async () => {
    await ready();
    const { workspace, task, slug } = await fixture();
    const fileId = await uploadReadyFile(task.id);
    expect((await call('POST', filesPath(slug), { fileId })).status).toBe(201);

    const mine = await call('POST', '/files/sign', { ids: [fileId] });
    expect(SignFilesResponse.parse(await mine.json()).files[0]).toMatchObject({
      id: fileId,
      status: 'signed',
    });

    const outsider = await createOutsider(workspace.id);
    const theirs = await call('POST', '/files/sign', { ids: [fileId] }, outsider.id);
    expect(SignFilesResponse.parse(await theirs.json()).files[0]).toMatchObject({
      id: fileId,
      status: 'unavailable',
    });
  });

  it('refuses an outsider already at upload-url with 404, without leaking the task', async () => {
    await ready();
    const { workspace, task } = await fixture();
    const outsider = await createOutsider(workspace.id);

    const created = await call(
      'POST',
      '/files/upload-url',
      { taskId: task.id, name: 'notes.txt', size: 10, mime: 'text/plain' },
      outsider.id,
    );
    expect(created.status).toBe(404);

    const unknown = await call(
      'POST',
      '/files/upload-url',
      { taskId: randomUUIDv7(), name: 'notes.txt', size: 10, mime: 'text/plain' },
      outsider.id,
    );
    expect(unknown.status).toBe(404);
  });

  it('applies the shared size limit and type check to task uploads', async () => {
    await ready();
    const { task } = await fixture();
    const created = await call('POST', '/files/upload-url', {
      taskId: task.id,
      name: 'huge.bin',
      size: FILE_MAX_SIZE_BYTES + 1,
      mime: 'application/octet-stream',
    });
    expect(created.status).toBe(413);
    expect(await created.json()).toMatchObject({ code: 'file.too_large' });

    const svg = await call('POST', '/files/upload-url', {
      taskId: task.id,
      name: 'logo.svg',
      size: 10,
      mime: 'image/svg+xml',
    });
    expect(svg.status).toBe(415);
    expect(await svg.json()).toMatchObject({ code: 'file.type_not_allowed' });
  });

  it('rejects attaching a file uploaded for another task or by another user', async () => {
    await ready();
    const { workspace, project, task, other, slug } = await fixture();

    const forOther = await uploadReadyFile(other.id);
    const wrongTask = await call('POST', filesPath(slug), { fileId: forOther });
    expect(wrongTask.status).toBe(400);
    expect(await wrongTask.json()).toMatchObject({ code: 'task.attachment_invalid' });

    // Even a fellow project member cannot attach the first member's upload.
    const member = await createMember(workspace.id, project.id);
    const foreign = await uploadReadyFile(task.id);
    const notMine = await call('POST', filesPath(slug), { fileId: foreign }, member.id);
    expect(notMine.status).toBe(400);
    expect(await notMine.json()).toMatchObject({ code: 'task.attachment_invalid' });
  });

  it('attaches idempotently, detaches and attaches again; a detached file is 404 on download', async () => {
    await ready();
    const { task, slug } = await fixture();
    const fileId = await uploadReadyFile(task.id);

    expect((await call('POST', filesPath(slug), { fileId })).status).toBe(201);
    const again = await call('POST', filesPath(slug), { fileId });
    expect(again.status).toBe(201);
    expect(TaskFileSchema.parse(await again.json()).id).toBe(fileId);

    const detached = await call('DELETE', `${filesPath(slug)}/${fileId}`);
    expect(detached.status).toBe(204);
    expect((await call('DELETE', `${filesPath(slug)}/${fileId}`)).status).toBe(404);
    expect((await call('GET', `/files/${fileId}/download`)).status).toBe(404);

    expect((await call('POST', filesPath(slug), { fileId })).status).toBe(201);
    expect((await call('GET', `/files/${fileId}/download`)).status).toBe(200);
  });

  it('attaches concurrently without a P2002: both racers answer the file', async () => {
    await ready();
    const { task, slug } = await fixture();
    const fileId = await uploadReadyFile(task.id);

    // The loser's lock wait begins while the winner is still inside its transaction; before the
    // repository read the attachment state in a fresh statement after the wait, the loser saw the
    // pre-wait snapshot, found nothing and hit the `attachments` primary key with a P2002.
    const [first, second] = await Promise.all([
      call('POST', filesPath(slug), { fileId }),
      call('POST', filesPath(slug), { fileId }),
    ]);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(TaskFileSchema.parse(await first.json()).id).toBe(fileId);
    expect(TaskFileSchema.parse(await second.json()).id).toBe(fileId);

    const taskAnswer = await call('GET', `/workspaces/${slug}/projects/WEB/tasks/WEB-1`);
    const parsed = TaskResponseSchema.parse(await taskAnswer.json());
    expect(parsed.files?.map((file) => file.id)).toEqual([fileId]);
  });

  it('forbids an outsider to attach or detach, without leaking the project', async () => {
    await ready();
    const { workspace, task, slug } = await fixture();
    const fileId = await uploadReadyFile(task.id);
    expect((await call('POST', filesPath(slug), { fileId })).status).toBe(201);

    const outsider = await createOutsider(workspace.id);
    const attach = await call('POST', filesPath(slug), { fileId }, outsider.id);
    expect(attach.status).toBe(404);
    const detach = await call('DELETE', `${filesPath(slug)}/${fileId}`, undefined, outsider.id);
    expect(detach.status).toBe(404);
  });
});
