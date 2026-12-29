import {
  type CreateTaskRequest,
  ProjectKey,
  TASK_CREATED_EVENT,
  TASK_UPDATED_EVENT,
  WorkspaceSlug,
} from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { ChecklistRepository } from './checklist.repository.js';
import type { TaskFilesRepository } from './task-files.repository.js';
import type {
  CreateTaskRepositoryResult,
  KeyedTaskRow,
  TasksRepository,
} from './tasks.repository.js';
import { TasksService } from './tasks.service.js';

const uuid = (n: number): string => `0193a4f2-7c1d-7b3e-8f00-${n.toString(16).padStart(12, '0')}`;
const WORKSPACE = uuid(1);
const WEB = uuid(2);
const OPS = uuid(3);
const AUTHOR = uuid(4);
const ANN = uuid(0xa);
const MESSAGE = uuid(0xb);
const CHANNEL = uuid(0xc);
const KEY = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const SLUG = WorkspaceSlug.parse('team');
const input: CreateTaskRequest = { title: 'Fix login', description: 'Steps', clientRequestId: KEY };

/** A service over one stored task at most; `hidden`: lookups that do not see it yet. */
function setup({ hidden = 0 }: { hidden?: number } = {}) {
  let stored: KeyedTaskRow | null = null;
  let misses = hidden;
  let message: Awaited<ReturnType<TasksRepository['findMessageForSource']>> = {
    id: MESSAGE,
    channelId: CHANNEL,
    parentId: null,
    deletedAt: null,
    kind: 'USER',
    bodyText: 'login is broken',
    author: { id: ANN, name: 'Ann' },
    channel: { workspaceId: WORKSPACE },
  };
  const createTask = vi.fn<TasksRepository['createTask']>(
    (workspaceId, projectId, { title, description, sourceMessageId, assigneeId }, _u, _w, more) => {
      stored = {
        id: uuid(21),
        number: 7,
        title,
        description,
        version: 1,
        position: 'a0',
        createdAt: new Date(),
        sourceMessageId: sourceMessageId ?? null,
        threadRootId: more?.threadRootId ?? null,
        threadRoot: sourceMessageId ? { channelId: CHANNEL } : null,
        sourceMessage: null,
        priority: 'MEDIUM',
        dueAt: null,
        blockedReason: null,
        projectId,
        project: { key: 'WEB', workspaceId },
        author: { id: AUTHOR, name: 'Author' },
        column: { id: uuid(22), name: 'To do', category: 'TODO' },
        assignee: assigneeId ? { id: assigneeId, name: 'Ann' } : null,
        clientRequestHash: more?.key?.clientRequestHash ?? null,
      };
      return Promise.resolve({ status: 'created', task: stored });
    },
  );
  const access = {
    getWorkspaceRole: vi.fn<AccessService['getWorkspaceRole']>().mockResolvedValue('MEMBER'),
    can: vi.fn<AccessService['can']>().mockResolvedValue(true),
  };
  const publish = vi.fn<RealtimePublisher['publishToTaskReaders']>().mockResolvedValue();
  const service = new TasksService(
    {
      findWorkspaceBySlug: () => Promise.resolve({ id: WORKSPACE }),
      findProjectByKey: (_workspace: string, key: string) =>
        Promise.resolve({ id: key === 'WEB' ? WEB : OPS, key: ProjectKey.parse(key) }),
      findMessageForSource: () => Promise.resolve(message),
      findByClientRequestId: () => {
        if (stored === null) return Promise.resolve(null);
        misses -= 1;
        return Promise.resolve(misses >= 0 ? null : stored);
      },
      createTask,
    } as unknown as TasksRepository,
    access as unknown as AccessService,
    { listForTask: () => Promise.resolve([]) } as unknown as ChecklistRepository,
    { listForTask: () => Promise.resolve([]) } as unknown as TaskFilesRepository,
    { publishToTaskReaders: publish } as unknown as RealtimePublisher,
  );
  return {
    access,
    createTask,
    publish,
    create: (change: Partial<CreateTaskRequest> = {}, project = 'WEB') =>
      service.createTask(SLUG, project, { ...input, ...change }, AUTHOR),
    change: (values: Partial<KeyedTaskRow>) => {
      if (stored) stored = { ...stored, ...values };
    },
    deleteMessage: () => {
      if (message) message = { ...message, deletedAt: new Date(), bodyText: '' };
    },
  };
}

const keyUsed = (taskKey: string | null) => ({
  status: 409,
  response: { statusCode: 409, code: 'task.client_request_id_reused', taskKey },
});

describe('a task created again under one key (UL-1022)', () => {
  it('is the first task as it is now, written and announced once', async () => {
    const { create, change, createTask, publish, access } = setup();
    expect(await create()).toMatchObject({ key: 'WEB-7', title: 'Fix login' });
    // Renamed, moved and unassigned meanwhile.
    change({ title: 'Fix sign-in', version: 4 });
    expect(await create()).toMatchObject({ key: 'WEB-7', title: 'Fix sign-in', version: 4 });
    expect(createTask).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
    expect(access.can).toHaveBeenLastCalledWith({ id: AUTHOR }, 'project.task.read', {
      workspaceId: WORKSPACE,
      projectId: WEB,
    });
  });

  it('is the first task for the same ids in another letter case', async () => {
    const { create, createTask } = setup();
    await create({ sourceMessageId: MESSAGE, assigneeId: ANN });
    await create({ sourceMessageId: MESSAGE.toUpperCase(), assigneeId: ANN.toUpperCase() });
    expect(createTask).toHaveBeenCalledOnce();
  });

  it('is the first task after the source message was deleted, without its text', async () => {
    const { create, deleteMessage, createTask } = setup();
    await create({ sourceMessageId: MESSAGE });
    deleteMessage();
    expect(await create({ sourceMessageId: MESSAGE })).toMatchObject({
      key: 'WEB-7',
      sourceMessage: { deleted: true, preview: null, authorName: null },
    });
    expect(createTask).toHaveBeenCalledOnce();
  });

  it('is the first task without the source text once its channel is closed to the author', async () => {
    const { create, access, deleteMessage } = setup();
    await create({ sourceMessageId: MESSAGE });
    access.can.mockImplementation((_user, permission) =>
      Promise.resolve(permission !== 'channel.read'),
    );
    const hidden = {
      messageId: null,
      channelId: null,
      authorName: null,
      preview: null,
      deleted: false,
      channelReadable: false,
    };
    const closed = await create({ sourceMessageId: MESSAGE });
    expect(closed).toMatchObject({ key: 'WEB-7', thread: { readable: false } });
    expect(closed.sourceMessage).toEqual(hidden);
    // Nor does it tell of a deletion there (UL-884).
    deleteMessage();
    expect((await create({ sourceMessageId: MESSAGE })).sourceMessage).toEqual(hidden);
  });

  it('asks once for the channel of the source and its thread (UL-884)', async () => {
    const { create, access } = setup();
    await create({ sourceMessageId: MESSAGE });
    access.can.mockClear();
    // One of two reads alone could still see a channel that was closed in between.
    let asked = 0;
    access.can.mockImplementation((_user, permission) =>
      Promise.resolve(permission !== 'channel.read' || (asked += 1) > 1),
    );
    expect(await create({ sourceMessageId: MESSAGE })).toMatchObject({
      sourceMessage: { channelReadable: false },
      thread: { readable: false },
    });
    expect(asked).toBe(1);
  });

  it('is the first task after the assignee has left, without them', async () => {
    const { create, change, createTask } = setup();
    await create({ assigneeId: ANN });
    change({ assignee: null, version: 2 });
    createTask.mockResolvedValue({ status: 'assignee_not_member' });
    expect(await create({ assigneeId: ANN })).toMatchObject({ key: 'WEB-7', assignee: null });
  });

  it.each<[string, () => Promise<CreateTaskRepositoryResult>]>([
    ['breaks the unique index', () => Promise.reject(new Error('unique violation'))],
    ['finds the assignee gone', () => Promise.resolve({ status: 'assignee_not_member' })],
  ])('is the task of a copy that won, when this one %s', async (_name, lose) => {
    const { create, createTask, publish } = setup({ hidden: 1 });
    await create();
    publish.mockClear();
    createTask.mockImplementationOnce(lose);
    expect(await create()).toMatchObject({ key: 'WEB-7' });
    expect(createTask).toHaveBeenCalledTimes(2);
    expect(publish).not.toHaveBeenCalled();
  });

  it('keeps the first error when nothing is stored under the key', async () => {
    const { create, createTask } = setup();
    const failure = new Error('no connection');
    createTask.mockRejectedValueOnce(failure);
    await expect(create()).rejects.toBe(failure);
    createTask.mockResolvedValueOnce({ status: 'assignee_not_member' });
    await expect(create()).rejects.toMatchObject({
      status: 400,
      response: { code: 'task.assignee_not_member' },
    });
  });

  it.each<[string, Partial<CreateTaskRequest>, string?]>([
    ['another title', { title: 'Fix logout' }],
    ['another description', { description: '' }],
    ['a source message', { sourceMessageId: MESSAGE }],
    ['an assignee', { assigneeId: ANN }],
    ['another project', {}, 'OPS'],
  ])('is refused with %s, and the refusal names the task', async (_name, change, project) => {
    const { create, createTask, publish } = setup();
    await create();
    await expect(create(change, project)).rejects.toMatchObject(keyUsed('WEB-7'));
    expect(createTask).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
  });

  it('is refused without naming a task the author cannot read any more', async () => {
    const { create, access } = setup();
    await create();
    access.can.mockResolvedValue(false);
    await expect(create()).rejects.toMatchObject(keyUsed(null));
    await expect(create({ title: 'Other' })).rejects.toMatchObject(keyUsed(null));
  });

  it('is refused without naming a task of another workspace', async () => {
    const { create, change } = setup();
    await create();
    change({ project: { key: 'WEB', workspaceId: uuid(9) } });
    await expect(create()).rejects.toMatchObject(keyUsed(null));
  });

  it('answers as to anybody outside when the author has left the workspace', async () => {
    const { create, access } = setup();
    await create();
    access.getWorkspaceRole.mockResolvedValue(null);
    await expect(create()).rejects.toMatchObject({
      status: 404,
      response: { code: 'project.not_found' },
    });
  });

  it.each([undefined, null])('is another task without a key (%s)', async (clientRequestId) => {
    const { create, createTask } = setup();
    await create({ clientRequestId });
    await create({ clientRequestId });
    expect(createTask).toHaveBeenCalledTimes(2);
    expect(createTask.mock.calls[0]?.[5]?.key).toBeUndefined();
  });
});

describe('a new task (UL-1022)', () => {
  const updated = [
    { projectId: WEB },
    TASK_UPDATED_EVENT,
    {
      workspaceSlug: SLUG,
      task: { key: 'WEB-7', projectKey: 'WEB', title: 'Fix login', status: 'TODO' },
      version: 1,
    },
  ];

  it('is announced to the readers of the project, also when no message is behind it', async () => {
    const { create, publish } = setup();
    await create();
    expect(publish.mock.calls).toEqual([updated]);
  });

  it('is announced to the readers of its message too', async () => {
    const { create, publish } = setup();
    await create({ sourceMessageId: MESSAGE });
    expect(publish.mock.calls).toEqual([
      [{ projectId: WEB, channelId: CHANNEL }, TASK_CREATED_EVENT, expect.anything()],
      updated,
    ]);
  });

  it('is created again after a deadlock, access checks included, and announced once', async () => {
    const { create, createTask, publish, access } = setup();
    createTask.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('deadlock detected', {
        code: 'P2034',
        clientVersion: 'test',
      }),
    );
    expect(await create({ clientRequestId: null })).toMatchObject({ key: 'WEB-7' });
    expect(createTask).toHaveBeenCalledTimes(2);
    expect(access.can).toHaveBeenCalledTimes(4); // project.read + project.task.write, twice
    expect(publish).toHaveBeenCalledOnce();
  });
});
