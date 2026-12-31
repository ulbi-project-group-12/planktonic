import { CreateWorkspaceRequestSchema, ProjectKey } from '@app/contracts';
import { HttpException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../core/prisma/prisma.service.js';
import { Prisma, WsRole } from '../../generated/prisma/client.js';
import { WorkspaceRepository } from './workspace.repository.js';

const input = CreateWorkspaceRequestSchema.parse({ name: 'My team', slug: 'my-team' });
const userId = 'user-id';
const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
const uniqueViolation = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
  code: 'P2002',
  clientVersion: 'test',
});

function setup() {
  const create = vi.fn<() => Promise<typeof workspace>>();
  const findUnique = vi.fn<() => Promise<{ id: string } | null>>();
  const findMany = vi.fn<() => Promise<(typeof workspace)[]>>();
  // The user row the transaction locks first: an ordinary account unless a test says otherwise.
  const lockUser = vi
    .fn<() => Promise<{ platform_role: string | null }[]>>()
    .mockResolvedValue([{ platform_role: null }]);
  const tx = { $queryRaw: lockUser, workspace: { create } };
  const prisma = {
    workspace: { create, findMany, findUnique },
    $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
  } as unknown as PrismaService;
  return { repository: new WorkspaceRepository(prisma), create, findMany, findUnique, lockUser };
}

describe('WorkspaceRepository.findAllForUser', () => {
  it('queries spaces by user membership and sorts them by slug', async () => {
    const { repository, findMany } = setup();
    findMany.mockResolvedValue([workspace]);

    await expect(repository.findAllForUser(userId)).resolves.toEqual([workspace]);
    expect(findMany).toHaveBeenCalledExactlyOnceWith({
      where: { members: { some: { userId } } },
      select: { id: true, name: true, slug: true },
      orderBy: { slug: 'asc' },
    });
  });

  it('returns an empty list when there are no matching workspaces', async () => {
    const { repository, findMany } = setup();
    findMany.mockResolvedValue([]);

    await expect(repository.findAllForUser(userId)).resolves.toEqual([]);
  });
});

describe('WorkspaceRepository.createWithOwner', () => {
  it('creates the workspace and its owner in one nested Prisma write', async () => {
    const { repository, create, findUnique, lockUser } = setup();
    create.mockResolvedValue(workspace);

    await expect(repository.createWithOwner(input, userId)).resolves.toEqual(workspace);
    expect(lockUser).toHaveBeenCalledOnce();
    expect(lockUser.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]!);
    expect(create).toHaveBeenCalledExactlyOnceWith({
      data: { ...input, members: { create: { userId, role: WsRole.OWNER } } },
      select: { id: true, name: true, slug: true },
    });
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('refuses a platform admin account before writing anything (ADR-0007 §1.3)', async () => {
    const { repository, create, lockUser } = setup();
    lockUser.mockResolvedValue([{ platform_role: 'PLATFORM_ADMIN' }]);

    const refusal = await repository
      .createWithOwner(input, userId)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(HttpException);
    expect((refusal as HttpException).getStatus()).toBe(403);
    expect((refusal as HttpException).getResponse()).toMatchObject({
      code: 'platform.admin_has_no_workspace_roles',
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses an account closed since the request was let in (UL-565)', async () => {
    const { repository, create, lockUser } = setup();
    lockUser.mockResolvedValue([]);

    const refusal = await repository
      .createWithOwner(input, userId)
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(HttpException);
    expect((refusal as HttpException).getStatus()).toBe(401);
    expect(lockUser).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining('deactivated_at IS NULL')]),
      userId,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('returns null after a uniqueness violation when the slug exists', async () => {
    const { repository, create, findUnique } = setup();
    create.mockRejectedValue(uniqueViolation);
    findUnique.mockResolvedValue({ id: workspace.id });

    await expect(repository.createWithOwner(input, userId)).resolves.toBeNull();
    expect(findUnique).toHaveBeenCalledExactlyOnceWith({
      where: { slug: input.slug },
      select: { id: true },
    });
  });

  it('rethrows a uniqueness violation when no workspace has the requested slug', async () => {
    const { repository, create, findUnique } = setup();
    create.mockRejectedValue(uniqueViolation);
    findUnique.mockResolvedValue(null);

    await expect(repository.createWithOwner(input, userId)).rejects.toBe(uniqueViolation);
  });

  it('propagates other errors without looking up the slug', async () => {
    const { repository, create, findUnique } = setup();
    const failure = new Error('Database unavailable');
    create.mockRejectedValue(failure);

    await expect(repository.createWithOwner(input, userId)).rejects.toBe(failure);
    expect(findUnique).not.toHaveBeenCalled();
  });
});

describe('WorkspaceRepository.removeMember', () => {
  const targetId = '019a8f00-0000-7000-8000-000000000005';
  const actorId = '019a8f00-0000-7000-8000-000000000006';

  it.each([
    [WsRole.MEMBER, 'member', { members: { some: { userId: targetId } } }],
    [WsRole.ADMIN, 'all', {}],
  ] as const)(
    'names the lost projects of a removed %s by the read scope of the role: %s (UL-300)',
    async (role, scope, filter) => {
      const removedAt = new Date('2026-12-22T10:00:00.000Z');
      const findProjects = vi.fn().mockResolvedValue([{ key: 'WEB' }]);
      const deleteProjectMembers = vi.fn().mockResolvedValue({ count: 1 });
      // Answers by what each statement reads: the clock, the two roles; no channels and no tasks.
      const queryRaw = vi.fn((sql: TemplateStringsArray, ...values: unknown[]) => {
        const text = sql.join('?');
        if (text.includes('clock_timestamp')) return Promise.resolve([{ now: removedAt }]);
        if (!text.includes('SELECT wm.role')) return Promise.resolve([]);
        return Promise.resolve([{ role: values.includes(targetId) ? role : WsRole.OWNER }]);
      });
      const tx = {
        $queryRaw: queryRaw,
        workspaceMember: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
        project: { findMany: findProjects },
        projectMember: { deleteMany: deleteProjectMembers },
        channelMember: { deleteMany: vi.fn() },
        channelInvite: { deleteMany: vi.fn() },
        invite: { updateMany: vi.fn() },
        channel: {
          findMany: vi.fn().mockResolvedValue([{ id: 'channel-a' }, { id: 'channel-b' }]),
        },
      };
      const repository = new WorkspaceRepository({
        $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx),
      } as unknown as PrismaService);
      const readScope = vi.fn(() => scope);
      const afterRemoved = vi.fn().mockResolvedValue(undefined);

      await expect(
        repository.removeMember(
          workspace.id,
          targetId,
          role,
          actorId,
          () => true,
          readScope,
          afterRemoved,
        ),
      ).resolves.toEqual({
        handedOver: [],
        affectedTasks: [],
        lostProjectKeys: ['WEB'],
        readableChannelIds: ['channel-a', 'channel-b'],
        removedAt,
      });

      expect(readScope).toHaveBeenCalledExactlyOnceWith(role);
      expect(findProjects).toHaveBeenCalledExactlyOnceWith({
        where: { workspaceId: workspace.id, ...filter },
        select: { key: true },
        orderBy: { key: 'asc' },
      });
      // Read while the memberships are still there.
      expect(findProjects.mock.invocationCallOrder[0]).toBeLessThan(
        deleteProjectMembers.mock.invocationCallOrder[0]!,
      );
      // Voice revocations lock last: after the tasks, the last raw statement here (ADR-0010 §4).
      expect(afterRemoved).toHaveBeenCalledExactlyOnceWith(tx, ['channel-a', 'channel-b']);
      expect(queryRaw.mock.calls.at(-1)![0].join('?')).toContain('FROM tasks');
      expect(afterRemoved.mock.invocationCallOrder[0]).toBeGreaterThan(
        queryRaw.mock.invocationCallOrder.at(-1)!,
      );
    },
  );
});

describe('the acting account is locked before its membership is read (UL-565)', () => {
  const actorId = '019a8f00-0000-7000-8000-000000000006';
  const targetId = '019a8f00-0000-7000-8000-000000000005';
  const id = workspace.id;
  const refuse = () => false;

  it.each<[string, (repository: WorkspaceRepository) => Promise<unknown>]>([
    ['updateWorkspace', (r) => r.updateWorkspace(id, actorId, { name: 'New' }, refuse)],
    [
      'removeMember',
      (r) => r.removeMember(id, targetId, WsRole.MEMBER, actorId, refuse, () => 'member'),
    ],
    [
      'changeMemberRole',
      (r) => r.changeMemberRole(id, targetId, WsRole.MEMBER, WsRole.ADMIN, actorId, refuse),
    ],
    [
      'createProjectWithAdmin',
      (r) =>
        r.createProjectWithAdmin(
          id,
          { name: 'P', key: ProjectKey.parse('WEB'), description: '' },
          actorId,
          refuse,
        ),
    ],
    [
      'updateProject',
      (r) => r.updateProject(id, id, actorId, { name: 'P', description: '' }, refuse),
    ],
    [
      'removeProjectMember',
      (r) => r.removeProjectMember(id, id, actorId, targetId, 'admin_remove', refuse),
    ],
    [
      'createInvite',
      (r) =>
        r.createInvite(
          {
            workspaceId: id,
            createdById: actorId,
            role: WsRole.MEMBER,
            tokenHash: 'hash',
            expiresAt: new Date(),
          },
          refuse,
        ),
    ],
    ['revokeInvite', (r) => r.revokeInvite({ id, workspaceId: id }, actorId, refuse)],
  ])('%s', async (_name, run) => {
    const statements: { text: string; values: unknown[] }[] = [];
    const tx = {
      $queryRaw: (sql: TemplateStringsArray, ...values: unknown[]) => {
        statements.push({ text: sql.join('?'), values });
        return Promise.resolve([]);
      },
    };
    const repository = new WorkspaceRepository({
      $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
    } as unknown as PrismaService);

    await run(repository);

    const locked = statements.findIndex(
      ({ text, values }) =>
        text.includes('FROM users WHERE id = ?::uuid FOR SHARE') && values[0] === actorId,
    );
    const read = statements.findIndex(({ text }) => text.includes('FROM workspace_members'));
    expect(locked).toBeGreaterThanOrEqual(0);
    expect(read).toBeGreaterThan(locked);
  });
});

describe('a removal reads the state of the acting account only (UL-1097)', () => {
  const actorId = '019a8f00-0000-7000-8000-000000000006';
  const targetId = '019a8f00-0000-7000-8000-000000000005';
  const id = workspace.id;

  function setupRemoval() {
    const roles: Record<string, string> = { [actorId]: WsRole.ADMIN, [targetId]: WsRole.MEMBER };
    const reads: Prisma.Sql[] = [];
    const none = vi.fn().mockResolvedValue([]);
    const gone = vi.fn().mockResolvedValue({ count: 1 });
    const tx = {
      $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = Prisma.sql(strings, ...values);
        if (sql.text.includes('clock_timestamp')) return Promise.resolve([{ now: new Date(0) }]);
        if (!/FROM (workspace|project)_members/.test(sql.text)) return Promise.resolve([]);
        reads.push(sql);
        const ids = sql.values.map(String).filter((value) => value in roles);
        return Promise.resolve(ids.map((user) => ({ user_id: user, role: roles[user] })));
      },
      workspaceMember: { deleteMany: gone },
      projectMember: { deleteMany: gone },
      project: { findMany: none },
      channel: { findMany: none },
      channelMember: { deleteMany: gone },
      channelInvite: { deleteMany: gone },
      invite: { updateMany: gone },
    };
    const repository = new WorkspaceRepository({
      $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
    } as unknown as PrismaService);
    return { repository, reads };
  }

  /** Every read asks for an open account of the actor, and of nobody else. */
  function expectOnlyActorChecked(reads: readonly Prisma.Sql[]) {
    expect(reads.length).toBeGreaterThan(0);
    for (const { text, values } of reads) {
      const spared = /deactivated_at IS NULL OR \w+\.user_id <> \$(\d+)/.exec(text);
      if (spared) expect(values[Number(spared[1]) - 1]).toBe(actorId);
      else expect(text.includes('deactivated_at IS NULL')).toBe(values.includes(actorId));
    }
  }

  it('from the workspace', async () => {
    const { repository, reads } = setupRemoval();
    const removed = await repository.removeMember(
      id,
      targetId,
      WsRole.MEMBER,
      actorId,
      (role) => role === WsRole.ADMIN,
      () => 'member',
    );
    expect(removed).toMatchObject({ handedOver: [], affectedTasks: [] });
    expectOnlyActorChecked(reads);
  });

  it('from a project', async () => {
    const { repository, reads } = setupRemoval();
    const removed = await repository.removeProjectMember(
      id,
      id,
      actorId,
      targetId,
      'admin_remove',
      (role) => role === WsRole.ADMIN,
    );
    expect(removed).toMatchObject({ handedOver: [], affectedTasks: [] });
    expectOnlyActorChecked(reads);
  });
});

// Prisma may read the accounts after the memberships: a ban in between finds the row chosen already.
describe('a member blocked while the list is read is not marked for others (UL-1106)', () => {
  const rows = (['MEMBER', 'ADMIN'] as const).map((role) => ({
    userId: role,
    role,
    user: { name: role, deactivatedAt: new Date() },
  }));
  const findMany = vi.fn().mockResolvedValue(rows);
  const repository = new WorkspaceRepository({
    workspaceMember: { findMany },
    projectMember: { findMany },
  } as unknown as PrismaService);
  const marks = (list: { role: string; blocked: boolean }[]) =>
    list.filter(({ blocked }) => blocked).map(({ role }) => role);

  it('in the workspace', async () => {
    expect(marks(await repository.listMembers('w'))).toEqual([]);
    expect(marks(await repository.listMembers('w', ['MEMBER', 'OWNER']))).toEqual(['MEMBER']);
  });

  it('in a project', async () => {
    expect(marks(await repository.listProjectMembers('w', 'p'))).toEqual([]);
    expect(marks(await repository.listProjectMembers('w', 'p', true))).toEqual(['MEMBER', 'ADMIN']);
  });
});
