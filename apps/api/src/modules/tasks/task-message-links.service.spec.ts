import { HttpException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import { ActorContext } from '../../core/access/actor-context.js';
import type { MessageKind } from '../../generated/prisma/client.js';
import type { TaskMessageLinksRepository } from './task-message-links.repository.js';
import { TaskMessageLinksService } from './task-message-links.service.js';
import type { TasksRepository } from './tasks.repository.js';

const USER = '00000000-0000-7000-8000-000000000001';
const WORKSPACE = '00000000-0000-7000-8000-000000000002';
const PROJECT = '00000000-0000-7000-8000-000000000003';
const TASK = '00000000-0000-7000-8000-000000000004';
const MESSAGE = '00000000-0000-7000-8000-000000000005';
const CHANNEL = '00000000-0000-7000-8000-000000000006';
const LINKED_AT = new Date('2026-12-10T10:00:00.000Z');

const tasks = {
  findWorkspaceBySlug: vi.fn<TasksRepository['findWorkspaceBySlug']>(),
  findProjectByKey: vi.fn<TasksRepository['findProjectByKey']>(),
  findByNumber: vi.fn<TasksRepository['findByNumber']>(),
  findMessageForSource: vi.fn<TasksRepository['findMessageForSource']>(),
};
const links = {
  listReadable: vi.fn<TaskMessageLinksRepository['listReadable']>(),
  link: vi.fn<TaskMessageLinksRepository['link']>(),
  unlink: vi.fn<TaskMessageLinksRepository['unlink']>(),
};
const access = {
  can: vi.fn<AccessService['can']>(),
  listReadableChannelIds: vi.fn<AccessService['listReadableChannelIds']>(),
};

const service = new TaskMessageLinksService(
  tasks as unknown as TasksRepository,
  links as unknown as TaskMessageLinksRepository,
  access as unknown as AccessService,
);

function message(overrides: { deletedAt?: Date | null; workspaceId?: string } = {}) {
  return {
    id: MESSAGE,
    channelId: CHANNEL,
    deletedAt: overrides.deletedAt ?? null,
    parentId: null,
    kind: 'USER' as MessageKind,
    bodyText: 'We agreed on the API shape',
    author: { id: USER, name: 'Ann' },
    channel: { workspaceId: overrides.workspaceId ?? WORKSPACE },
  };
}

function linkRow(deletedAt: Date | null = null) {
  return {
    createdAt: LINKED_AT,
    message: {
      id: MESSAGE,
      channelId: CHANNEL,
      deletedAt,
      kind: 'USER' as MessageKind,
      bodyText: deletedAt ? '' : 'We agreed on the API shape',
      author: { name: 'Ann' },
    },
  };
}

async function expectStatus(promise: Promise<unknown>, status: number, code: string) {
  const error: unknown = await promise.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(HttpException);
  const http = error as HttpException;
  expect(http.getStatus()).toBe(status);
  expect(http.getResponse()).toMatchObject({ code });
}

/** `can` answers per permission; everything not listed is granted. */
function deny(...permissions: string[]) {
  access.can.mockImplementation((_user, permission) =>
    Promise.resolve(!permissions.includes(permission)),
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  tasks.findWorkspaceBySlug.mockResolvedValue({ id: WORKSPACE });
  tasks.findProjectByKey.mockResolvedValue({ id: PROJECT, key: 'WEB' });
  tasks.findByNumber.mockResolvedValue({ id: TASK } as Awaited<
    ReturnType<TasksRepository['findByNumber']>
  >);
  tasks.findMessageForSource.mockResolvedValue(message());
  links.listReadable.mockResolvedValue([]);
  links.link.mockResolvedValue(linkRow());
  links.unlink.mockResolvedValue();
  access.listReadableChannelIds.mockResolvedValue([CHANNEL]);
  deny();
});

describe('list', () => {
  it('filters the links by the channels the reader may read', async () => {
    links.listReadable.mockResolvedValue([linkRow()]);
    await expect(service.list('acme', 'WEB', 'WEB-1', USER)).resolves.toEqual([
      {
        messageId: MESSAGE,
        channelId: CHANNEL,
        authorName: 'Ann',
        preview: 'We agreed on the API shape',
        deleted: false,
        linkedAt: LINKED_AT.toISOString(),
      },
    ]);
    expect(access.listReadableChannelIds).toHaveBeenCalledWith({ id: USER }, WORKSPACE);
    expect(links.listReadable).toHaveBeenCalledWith(TASK, [CHANNEL]);
  });

  it('turns a deleted message into a tombstone without author or text', async () => {
    links.listReadable.mockResolvedValue([linkRow(new Date())]);
    const [row] = await service.list('acme', 'WEB', 'WEB-1', USER);
    expect(row).toMatchObject({ authorName: null, preview: null, deleted: true });
  });

  it('hides the text of a pull request message from a support session only (UL-330)', async () => {
    const row = linkRow();
    row.message.kind = 'GITHUB';
    links.listReadable.mockResolvedValue([row]);
    const list = () => service.list('acme', 'WEB', 'WEB-1', USER);
    const support = { id: 'i', adminUserId: 'a', parentSessionId: 's' };
    const [hidden] = await ActorContext.run(list, support);
    expect(hidden!.preview).toBe('Not shown in a support session.');
    await expect(list()).resolves.toMatchObject([{ preview: 'We agreed on the API shape' }]);
  });

  it('cuts the preview at 200 code points', async () => {
    const long = linkRow();
    long.message.bodyText = '😀'.repeat(300);
    links.listReadable.mockResolvedValue([long]);
    const [row] = await service.list('acme', 'WEB', 'WEB-1', USER);
    expect(Array.from(row!.preview!)).toHaveLength(200);
  });

  it('is a 404 for a project the user cannot see', async () => {
    deny('project.read');
    await expectStatus(service.list('acme', 'WEB', 'WEB-1', USER), 404, 'project.not_found');
  });

  it('is a 403 without the right to read tasks', async () => {
    deny('project.task.read');
    await expectStatus(service.list('acme', 'WEB', 'WEB-1', USER), 403, 'task.read_forbidden');
  });

  it('is a 404 for a task key of another project or a missing number', async () => {
    await expectStatus(service.list('acme', 'WEB', 'PL-1', USER), 404, 'task.not_found');
    tasks.findByNumber.mockResolvedValue(null);
    await expectStatus(service.list('acme', 'WEB', 'WEB-9', USER), 404, 'task.not_found');
  });
});

describe('link', () => {
  it('links a readable message to a task the user may edit', async () => {
    await expect(service.link('acme', 'WEB', 'WEB-1', MESSAGE, USER)).resolves.toMatchObject({
      messageId: MESSAGE,
      deleted: false,
    });
    expect(links.link).toHaveBeenCalledWith(TASK, MESSAGE, USER);
    expect(access.can).toHaveBeenCalledWith({ id: USER }, 'channel.read', { channelId: CHANNEL });
  });

  it('is a 403 without the right to edit the task', async () => {
    deny('project.task.write');
    await expectStatus(
      service.link('acme', 'WEB', 'WEB-1', MESSAGE, USER),
      403,
      'task.write_forbidden',
    );
    expect(links.link).not.toHaveBeenCalled();
  });

  it.each([
    [
      'a channel the user cannot read',
      () => {
        deny('channel.read');
      },
    ],
    ['an unknown message', () => tasks.findMessageForSource.mockResolvedValue(null)],
    [
      'a deleted message',
      () => tasks.findMessageForSource.mockResolvedValue(message({ deletedAt: new Date() })),
    ],
    [
      'a message of another workspace',
      () => tasks.findMessageForSource.mockResolvedValue(message({ workspaceId: PROJECT })),
    ],
  ])('is the same 403 for %s', async (_case, arrange) => {
    arrange();
    await expectStatus(
      service.link('acme', 'WEB', 'WEB-1', MESSAGE, USER),
      403,
      'task.link_message_forbidden',
    );
    expect(links.link).not.toHaveBeenCalled();
  });
});

describe('unlink', () => {
  it('removes the link, also from a deleted message', async () => {
    tasks.findMessageForSource.mockResolvedValue(message({ deletedAt: new Date() }));
    await service.unlink('acme', 'WEB', 'WEB-1', MESSAGE, USER);
    expect(links.unlink).toHaveBeenCalledWith(TASK, MESSAGE);
  });

  it('is a 403 without the right to edit the task', async () => {
    deny('project.task.write');
    await expectStatus(
      service.unlink('acme', 'WEB', 'WEB-1', MESSAGE, USER),
      403,
      'task.write_forbidden',
    );
  });

  it('is a 404 for a message in a channel the user cannot read', async () => {
    deny('channel.read');
    await expectStatus(
      service.unlink('acme', 'WEB', 'WEB-1', MESSAGE, USER),
      404,
      'task.linked_message_not_found',
    );
    expect(links.unlink).not.toHaveBeenCalled();
  });
});
