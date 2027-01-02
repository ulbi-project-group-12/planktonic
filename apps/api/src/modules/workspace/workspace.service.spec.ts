import { ConflictException, Logger } from '@nestjs/common';
import {
  CreateWorkspaceRequestSchema,
  PROJECT_ADDED_EVENT,
  PROJECT_CHANGED_EVENT,
  PROJECT_REMOVED_EVENT,
  ProjectMemberSchema,
  TASK_UPDATED_EVENT,
  WorkspaceSlugConflictResponseSchema,
} from '@app/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { AccessService } from '../../core/access/access.service.js';
import type { WorkspaceRepository } from './workspace.repository.js';
import type { PresenceService } from '../../core/realtime/presence/presence.service.js';
import type { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import type { UnassignedTask } from '../tasks/tasks.repository.js';
import { WorkspaceService } from './workspace.service.js';
import type { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import type { VoiceRevocationService } from '../voice/voice-revocation.service.js';
import { apiError } from '../../core/errors/api-error.js';
import { settingsStub } from '../../core/settings/settings.testing.js';
import { Prisma } from '../../generated/prisma/client.js';

const input = CreateWorkspaceRequestSchema.parse({ name: 'My team', slug: 'my-team' });
const userId = 'user-id';

function setup(settings = settingsStub()) {
  const enforce = vi.fn<UserRateLimits['enforce']>().mockResolvedValue(undefined);
  const createWithOwner = vi.fn<WorkspaceRepository['createWithOwner']>();
  const findAllForUser = vi.fn<WorkspaceRepository['findAllForUser']>();
  const findBySlug = vi.fn<WorkspaceRepository['findBySlug']>();
  const getWorkspaceRole = vi.fn<AccessService['getWorkspaceRole']>();
  const can = vi.fn<AccessService['can']>();
  const listMembers = vi.fn<WorkspaceRepository['listMembers']>();
  const changeMemberRole = vi.fn<WorkspaceRepository['changeMemberRole']>();
  const findMemberRole = vi.fn<WorkspaceRepository['findMemberRole']>();
  const removeMember = vi.fn<WorkspaceRepository['removeMember']>();
  const listActiveInvites = vi.fn<WorkspaceRepository['listActiveInvites']>();
  const findInviteById = vi.fn<WorkspaceRepository['findInviteById']>();
  const revokeInvite = vi.fn<WorkspaceRepository['revokeInvite']>();
  const canRemoveWorkspaceMember = vi.fn<AccessService['canRemoveWorkspaceMember']>();
  const listChannelIds = vi.fn<WorkspaceRepository['listChannelIds']>().mockResolvedValue([]);
  const listAllReadableChannelIds = vi
    .fn<AccessService['listAllReadableChannelIds']>()
    .mockResolvedValue([]);
  const listConversationIds = vi
    .fn<WorkspaceRepository['listConversationIds']>()
    .mockResolvedValue([]);
  const findInvite = vi.fn<WorkspaceRepository['findInvite']>();
  const acceptInvite = vi.fn<WorkspaceRepository['acceptInvite']>();
  const updateWorkspace = vi.fn<WorkspaceRepository['updateWorkspace']>();
  const findProjectByKey = vi.fn<WorkspaceRepository['findProjectByKey']>();
  const addProjectMember = vi.fn<WorkspaceRepository['addProjectMember']>();
  const changeProjectMemberRole = vi.fn<WorkspaceRepository['changeProjectMemberRole']>();
  const removeProjectMember = vi.fn<WorkspaceRepository['removeProjectMember']>();
  const updateProject = vi.fn<WorkspaceRepository['updateProject']>();
  const publish = vi.fn<RealtimePublisher['publish']>();
  const publishToChannel = vi
    .fn<RealtimePublisher['publishToChannel']>()
    .mockResolvedValue(undefined);
  const publishToTaskReaders = vi
    .fn<RealtimePublisher['publishToTaskReaders']>()
    .mockResolvedValue(undefined);
  const voiceRecord = vi.fn<VoiceRevocationService['record']>().mockResolvedValue(undefined);
  const voiceRotate = vi.fn<VoiceRevocationService['rotate']>().mockResolvedValue(undefined);
  const online = vi.fn<PresenceService['online']>();
  const canUpdateProject = vi.fn<AccessService['canUpdateProject']>().mockReturnValue(true);
  const canUpdateWorkspace = vi.fn<AccessService['canUpdateWorkspace']>().mockReturnValue(true);
  const projectReadScopeOf = vi.fn<AccessService['projectReadScopeOf']>();
  const service = new WorkspaceService(
    {
      createWithOwner,
      findAllForUser,
      findBySlug,
      listMembers,
      changeMemberRole,
      findMemberRole,
      removeMember,
      listActiveInvites,
      findInviteById,
      revokeInvite,
      listChannelIds,
      listConversationIds,
      findInvite,
      acceptInvite,
      updateWorkspace,
      findProjectByKey,
      addProjectMember,
      changeProjectMemberRole,
      removeProjectMember,
      updateProject,
    } as unknown as WorkspaceRepository,
    {
      can,
      getWorkspaceRole,
      canRemoveWorkspaceMember,
      canUpdateProject,
      canUpdateWorkspace,
      projectReadScopeOf,
      listAllReadableChannelIds,
    } as unknown as AccessService,
    { publish, publishToChannel, publishToTaskReaders } as unknown as RealtimePublisher,
    { record: voiceRecord, rotate: voiceRotate } as unknown as VoiceRevocationService,
    { online } as unknown as PresenceService,
    settings,
    { enforce } as unknown as UserRateLimits,
  );
  return {
    service,
    enforce,
    online,
    createWithOwner,
    findAllForUser,
    findBySlug,
    listMembers,
    changeMemberRole,
    findMemberRole,
    removeMember,
    listActiveInvites,
    findInviteById,
    revokeInvite,
    canRemoveWorkspaceMember,
    can,
    getWorkspaceRole,
    listChannelIds,
    listAllReadableChannelIds,
    listConversationIds,
    findInvite,
    acceptInvite,
    updateWorkspace,
    findProjectByKey,
    addProjectMember,
    changeProjectMemberRole,
    removeProjectMember,
    updateProject,
    canUpdateProject,
    canUpdateWorkspace,
    projectReadScopeOf,
    publish,
    publishToChannel,
    publishToTaskReaders,
    voiceRecord,
    voiceRotate,
  };
}

const unassignedTask: UnassignedTask = {
  id: 'task-1',
  number: 1,
  version: 2,
  title: 'Task',
  status: 'TODO',
  projectId: '019a8f00-0000-7000-8000-000000000005',
  projectKey: 'WEB',
};

function deadlockError(): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('deadlock detected', {
    code: 'P2010',
    clientVersion: '7.10.1',
    meta: {
      driverAdapterError: {
        name: 'DriverAdapterError',
        cause: { originalCode: '40P01', kind: 'TransactionWriteConflict' },
      },
    },
  });
}

describe('WorkspaceService.listForUser', () => {
  it('passes the user ID to the repository and returns the workspace list', async () => {
    const { service, findAllForUser } = setup();
    const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
    findAllForUser.mockResolvedValue([workspace]);

    await expect(service.listForUser(userId)).resolves.toEqual([workspace]);
    expect(findAllForUser).toHaveBeenCalledExactlyOnceWith(userId);
  });

  it('returns an empty list for a user without memberships', async () => {
    const { service, findAllForUser } = setup();
    findAllForUser.mockResolvedValue([]);

    await expect(service.listForUser(userId)).resolves.toEqual([]);
  });
});

describe('WorkspaceService.getBySlugForUser', () => {
  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };

  it('resolves the slug and delegates access for the workspace ID', async () => {
    const { service, findBySlug, can, getWorkspaceRole } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    getWorkspaceRole.mockResolvedValue('OWNER');

    await expect(service.getBySlugForUser(input.slug, userId)).resolves.toEqual({
      ...workspace,
      role: 'OWNER',
      canCreateProject: true,
      aiEnabled: true,
    });
    expect(findBySlug).toHaveBeenCalledExactlyOnceWith(input.slug);
    expect(can).toHaveBeenNthCalledWith(1, { id: userId }, 'workspace.read', {
      workspaceId: workspace.id,
    });
    expect(can).toHaveBeenNthCalledWith(2, { id: userId }, 'project.create', {
      workspaceId: workspace.id,
    });
    expect(getWorkspaceRole).toHaveBeenCalledExactlyOnceWith({ id: userId }, workspace.id);
  });

  // The same function that refuses a new request (`AiRequestsService`).
  it.each([true, false])('says aiEnabled: %s as the switch ai.enabled does', async (enabled) => {
    const { service, findBySlug, can, getWorkspaceRole } = setup(
      settingsStub({ 'ai.enabled': enabled }),
    );
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    getWorkspaceRole.mockResolvedValue('MEMBER');

    await expect(service.getBySlugForUser(input.slug, userId)).resolves.toMatchObject({
      aiEnabled: enabled,
    });
  });

  it.each([workspace, null])(
    'returns the same 404 for a hidden or absent workspace',
    async (found) => {
      const { service, findBySlug, can, getWorkspaceRole } = setup();
      findBySlug.mockResolvedValue(found);
      can.mockResolvedValue(false);

      await expect(service.getBySlugForUser(input.slug, userId)).rejects.toThrow(
        apiError(404, 'workspace.not_found'),
      );
      expect(getWorkspaceRole).not.toHaveBeenCalled();
    },
  );
});

describe('WorkspaceService.create', () => {
  it('requests a workspace for the current user and returns the workspace response', async () => {
    const { service, createWithOwner } = setup();
    const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
    createWithOwner.mockResolvedValue(workspace);

    await expect(service.create(input, userId)).resolves.toEqual(workspace);
    expect(createWithOwner).toHaveBeenCalledExactlyOnceWith(input, userId);
  });

  it('throws a 409 with the documented slug field error when the slug is taken', async () => {
    const { service, createWithOwner } = setup();
    createWithOwner.mockResolvedValue(null);

    const error: unknown = await service.create(input, userId).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(ConflictException);
    if (!(error instanceof ConflictException)) throw error;
    expect(error.getStatus()).toBe(409);
    expect(WorkspaceSlugConflictResponseSchema.parse(error.getResponse()).issues).toEqual([
      { path: 'slug', code: 'workspace.slug_taken', message: 'This slug is already taken' },
    ]);
  });

  it('counts the workspace before the insert, and only once its slug is free (UL-920)', async () => {
    const { service, createWithOwner, findBySlug, enforce } = setup();
    findBySlug.mockResolvedValueOnce({ id: 'w-1', ...input });

    await expect(service.create(input, userId)).rejects.toMatchObject({ status: 409 });
    expect(enforce).not.toHaveBeenCalled();
    expect(createWithOwner).not.toHaveBeenCalled();

    createWithOwner.mockResolvedValue({ id: '019a8f00-0000-7000-8000-000000000004', ...input });
    await service.create(input, userId);
    expect(enforce).toHaveBeenCalledExactlyOnceWith('workspace.create', userId);
    expect(enforce).toHaveBeenCalledBefore(createWithOwner);
  });

  it('creates nothing over the limit (UL-920)', async () => {
    const { service, createWithOwner, enforce } = setup();
    const refusal = new Error('429');
    enforce.mockRejectedValue(refusal);

    await expect(service.create(input, userId)).rejects.toBe(refusal);
    expect(createWithOwner).not.toHaveBeenCalled();
  });

  it('propagates repository failures', async () => {
    const { service, createWithOwner } = setup();
    const failure = new Error('Database unavailable');
    createWithOwner.mockRejectedValue(failure);

    await expect(service.create(input, userId)).rejects.toBe(failure);
  });
});

describe('WorkspaceService.update', () => {
  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
  const renamed = { ...workspace, name: 'Renamed team' };
  const patch = { name: 'Renamed team' };

  it('checks read then update access, and writes from the role re-read under the lock', async () => {
    const { service, findBySlug, can, updateWorkspace, canUpdateWorkspace } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    updateWorkspace.mockResolvedValue(renamed);

    await expect(service.update(input.slug, patch, userId)).resolves.toEqual(renamed);
    expect(can.mock.calls).toEqual([
      [{ id: userId }, 'workspace.read', { workspaceId: workspace.id }],
      [{ id: userId }, 'workspace.update', { workspaceId: workspace.id }],
    ]);
    expect(updateWorkspace).toHaveBeenCalledExactlyOnceWith(
      workspace.id,
      userId,
      patch,
      expect.any(Function),
    );

    // The repository re-checks the actor's role under the row lock against the same matrix row.
    const recheck = updateWorkspace.mock.calls[0]![3];
    canUpdateWorkspace.mockReturnValue(false);
    expect(recheck('MEMBER')).toBe(false);
    expect(canUpdateWorkspace).toHaveBeenCalledExactlyOnceWith('MEMBER');
  });

  it.each([workspace, null])(
    'returns the same 404 for a hidden or absent workspace',
    async (found) => {
      const { service, findBySlug, can, updateWorkspace } = setup();
      findBySlug.mockResolvedValue(found);
      can.mockResolvedValue(false);

      await expect(service.update(input.slug, patch, userId)).rejects.toThrow(
        apiError(404, 'workspace.not_found'),
      );
      expect(updateWorkspace).not.toHaveBeenCalled();
    },
  );

  it('returns 403 to a member without the update right', async () => {
    const { service, findBySlug, can, updateWorkspace } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockImplementation((_user, permission) =>
      Promise.resolve(permission !== 'workspace.update'),
    );

    await expect(service.update(input.slug, patch, userId)).rejects.toThrow(
      apiError(403, 'workspace.update_forbidden'),
    );
    expect(updateWorkspace).not.toHaveBeenCalled();
  });

  it('returns 404 when the actor is removed between the read and the update check', async () => {
    const { service, findBySlug, can, updateWorkspace } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(false).mockResolvedValueOnce(true);

    await expect(service.update(input.slug, patch, userId)).rejects.toThrow(
      apiError(404, 'workspace.not_found'),
    );
    expect(updateWorkspace).not.toHaveBeenCalled();
  });

  it('returns 403 when the actor lost the right between the check and the write', async () => {
    const { service, findBySlug, can, updateWorkspace } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    updateWorkspace.mockResolvedValue('forbidden');

    await expect(service.update(input.slug, patch, userId)).rejects.toThrow(
      apiError(403, 'workspace.update_forbidden'),
    );
  });

  it('returns 404 when the membership is gone between the check and the write', async () => {
    const { service, findBySlug, can, updateWorkspace } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    updateWorkspace.mockResolvedValue(undefined);

    await expect(service.update(input.slug, patch, userId)).rejects.toThrow(
      apiError(404, 'workspace.not_found'),
    );
  });
});

describe('WorkspaceService.updateProject', () => {
  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
  const project = {
    id: '019a8f00-0000-7000-8000-000000000005',
    key: 'WEB',
    name: 'Stored name',
    description: 'Stored description',
  };
  const patch = { name: 'Mine', expected: { name: ['Seen'] } };
  const open = () => {
    const all = setup();
    all.findBySlug.mockResolvedValue(workspace);
    all.findProjectByKey.mockResolvedValue(project);
    all.can.mockResolvedValue(true);
    const save = () => all.service.updateProject(input.slug, 'WEB', patch, userId);
    return { ...all, save };
  };

  it('answers a conflict with the stored project and tells nobody (UL-1129)', async () => {
    const { save, updateProject, publish, publishToTaskReaders } = open();
    updateProject.mockResolvedValue({ conflict: project });
    const error: unknown = await save().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ConflictException);
    expect((error as ConflictException).getResponse()).toEqual({
      statusCode: 409,
      code: 'project.version_conflict',
      message: 'The project has been changed by someone else',
      error: 'Conflict',
      project: { ...project, canCreateChannel: true },
    });
    expect(publish).not.toHaveBeenCalled();
    expect(publishToTaskReaders).not.toHaveBeenCalled();
  });

  it.each([
    ['project.read', 404, 'project.not_found'],
    ['project.update', 403, 'project.update_forbidden'],
  ] as const)('compares nothing for somebody without %s', async (missing, status, code) => {
    const { save, can, updateProject } = open();
    can.mockImplementation((_user, permission) => Promise.resolve(permission !== missing));
    await expect(save()).rejects.toThrow(apiError(status, code));
    expect(updateProject).not.toHaveBeenCalled();
  });
});

describe('WorkspaceService.listMembers', () => {
  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
  const memberId = '019a8f00-0000-7000-8000-000000000005';

  it('checks workspace.member.list and returns only the ID, name and role of each member', async () => {
    const { service, findBySlug, can, listMembers } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    listMembers.mockResolvedValue([
      { userId: memberId, role: 'ADMIN', name: 'Ada', blocked: false },
    ]);

    await expect(service.listMembers(input.slug, userId)).resolves.toEqual([
      { userId: memberId, name: 'Ada', role: 'ADMIN' },
    ]);
    expect(can).toHaveBeenCalledExactlyOnceWith({ id: userId }, 'workspace.member.list', {
      workspaceId: workspace.id,
    });
    expect(listMembers).toHaveBeenCalledExactlyOnceWith(workspace.id, []);
  });

  // UL-1106: the roles of the blocked members the repository is asked for follow the removal right.
  it.each([
    ['an owner', ['MEMBER', 'ADMIN'], ['MEMBER', 'ADMIN', 'OWNER']],
    ['an admin', ['MEMBER'], ['MEMBER', 'OWNER']],
    ['somebody without the right, or a support session', [], []],
  ])('asks for the blocked members %s may remove', async (_who, removable, asked) => {
    const { service, findBySlug, can, listMembers } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockImplementation((_user, permission, scope) =>
      Promise.resolve(
        permission === 'workspace.member.list' ||
          (permission === 'workspace.member.remove' && removable.includes(scope?.targetRole ?? '')),
      ),
    );
    listMembers.mockResolvedValue([
      { userId: memberId, role: 'MEMBER', name: 'Ada', blocked: true },
    ]);

    await expect(service.listMembers(input.slug, userId, true)).resolves.toEqual([
      { userId: memberId, name: 'Ada', role: 'MEMBER', blocked: true },
    ]);
    expect(listMembers).toHaveBeenCalledExactlyOnceWith(workspace.id, asked);
  });

  it.each([workspace, null])(
    'returns the same 404 for a hidden or absent workspace',
    async (found) => {
      const { service, findBySlug, can, listMembers } = setup();
      findBySlug.mockResolvedValue(found);
      can.mockResolvedValue(false);

      await expect(service.listMembers(input.slug, userId)).rejects.toThrow(
        apiError(404, 'workspace.not_found'),
      );
      expect(listMembers).not.toHaveBeenCalled();
    },
  );
});

describe('WorkspaceService.presenceSnapshot', () => {
  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
  const ada = '019a8f00-0000-7000-8000-000000000005';
  const bob = '019a8f00-0000-7000-8000-000000000006';

  it('checks workspace.member.list and lists the members who are online', async () => {
    const { service, findBySlug, can, listMembers, online } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    listMembers.mockResolvedValue([
      { userId: ada, role: 'ADMIN', name: 'Ada', blocked: false },
      { userId: bob, role: 'MEMBER', name: 'Bob', blocked: false },
    ]);
    online.mockResolvedValue([bob]);

    await expect(service.presenceSnapshot(input.slug, userId)).resolves.toEqual({
      onlineUserIds: [bob],
    });
    expect(can).toHaveBeenCalledExactlyOnceWith({ id: userId }, 'workspace.member.list', {
      workspaceId: workspace.id,
    });
    expect(online).toHaveBeenCalledExactlyOnceWith([ada, bob]);
  });

  it.each([workspace, null])(
    'returns the same 404 for a hidden or absent workspace',
    async (found) => {
      const { service, findBySlug, can, online } = setup();
      findBySlug.mockResolvedValue(found);
      can.mockResolvedValue(false);

      await expect(service.presenceSnapshot(input.slug, userId)).rejects.toThrow(
        apiError(404, 'workspace.not_found'),
      );
      expect(online).not.toHaveBeenCalled();
    },
  );

  it('answers 503 instead of an empty list when presence cannot be read', async () => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const { service, findBySlug, can, listMembers, online } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    listMembers.mockResolvedValue([{ userId: ada, role: 'ADMIN', name: 'Ada', blocked: false }]);
    online.mockRejectedValue(new Error('redis down'));

    await expect(service.presenceSnapshot(input.slug, userId)).rejects.toThrow(
      apiError(503, 'service.unavailable'),
    );
  });
});

describe('WorkspaceService.removeMember', () => {
  type Removal = Exclude<Awaited<ReturnType<WorkspaceRepository['removeMember']>>, string>;
  const removal = (outcome: Partial<Removal> = {}): Removal => ({
    handedOver: [],
    affectedTasks: [],
    lostProjectKeys: [],
    readableChannelIds: [],
    removedAt: new Date('2026-12-22T10:00:00.000Z'),
    ...outcome,
  });

  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
  const targetId = '019a8f00-0000-7000-8000-000000000005';

  it('authorizes with the target role, then removes from the role it checked', async () => {
    const {
      service,
      findBySlug,
      can,
      findMemberRole,
      removeMember,
      canRemoveWorkspaceMember,
      projectReadScopeOf,
    } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('ADMIN');
    removeMember.mockResolvedValue(removal());

    await expect(service.removeMember(input.slug, userId, targetId)).resolves.toBeUndefined();
    expect(findMemberRole).toHaveBeenCalledExactlyOnceWith(workspace.id, targetId);
    expect(can).toHaveBeenLastCalledWith({ id: userId }, 'workspace.member.remove', {
      workspaceId: workspace.id,
      targetRole: 'ADMIN',
    });
    expect(removeMember).toHaveBeenCalledExactlyOnceWith(
      workspace.id,
      targetId,
      'ADMIN',
      userId,
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
    );

    // The repository re-checks the actor under the row lock with the same target role.
    const recheck = removeMember.mock.calls[0]![4];
    canRemoveWorkspaceMember.mockReturnValue(false);
    expect(recheck('ADMIN')).toBe(false);
    expect(canRemoveWorkspaceMember).toHaveBeenCalledExactlyOnceWith('ADMIN', 'ADMIN');

    // Which projects are named follows the access rule for the removed role (UL-300).
    const readScope = removeMember.mock.calls[0]![5];
    projectReadScopeOf.mockReturnValue('member');
    expect(readScope('MEMBER')).toBe('member');
    expect(projectReadScopeOf).toHaveBeenCalledExactlyOnceWith('MEMBER');
  });

  it('tells the removed member which of the channels they had they can no longer read', async () => {
    const setupResult = setup();
    const { service, findBySlug, can, findMemberRole, removeMember } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    removeMember.mockResolvedValue(removal());
    // `channel-never` is a private channel of the workspace the member never could read: it must
    // not appear in the event.
    setupResult.listChannelIds.mockResolvedValue(['channel-a', 'channel-dm', 'channel-never']);
    setupResult.listAllReadableChannelIds
      .mockResolvedValueOnce(['channel-a', 'channel-dm', 'other-workspace'])
      .mockResolvedValueOnce(['channel-dm', 'other-workspace']);
    removeMember.mockImplementation(() => {
      // The before-set is read before the removal runs.
      expect(setupResult.listAllReadableChannelIds).toHaveBeenCalledOnce();
      return Promise.resolve(removal());
    });

    await service.removeMember(input.slug, userId, targetId);

    expect(setupResult.listAllReadableChannelIds).toHaveBeenCalledTimes(2);
    expect(setupResult.publish).toHaveBeenCalledExactlyOnceWith(
      `user:${targetId}`,
      'channel:removed',
      { channelIds: ['channel-a'] },
    );
  });

  it('tells a blocked member, who reads nothing by the access rule, what the removal read (UL-1097)', async () => {
    const { service, findBySlug, can, findMemberRole, removeMember, publish } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    removeMember.mockResolvedValue(removal({ readableChannelIds: ['channel-a'] }));

    await service.removeMember(input.slug, userId, targetId);

    expect(publish).toHaveBeenCalledExactlyOnceWith(`user:${targetId}`, 'channel:removed', {
      channelIds: ['channel-a'],
    });
  });

  it('tells the removed member about each project they lost, after the commit and the lost channels (UL-300)', async () => {
    const setupResult = setup();
    const { service, findBySlug, can, findMemberRole, removeMember, publish } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    setupResult.listChannelIds.mockResolvedValue(['channel-a']);
    setupResult.listAllReadableChannelIds
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce([]);
    // The aborted attempt announces nothing; the committed one announces each project once.
    removeMember.mockRejectedValueOnce(deadlockError()).mockImplementationOnce(() => {
      expect(publish).not.toHaveBeenCalled();
      return Promise.resolve(removal({ lostProjectKeys: ['OPS', 'WEB'] }));
    });

    await service.removeMember(input.slug, userId, targetId.toUpperCase());

    const removedAt = '2026-12-22T10:00:00.000Z';
    expect(publish.mock.calls).toEqual([
      [`user:${targetId}`, 'channel:removed', { channelIds: ['channel-a'] }],
      [
        `user:${targetId}`,
        PROJECT_REMOVED_EVENT,
        { workspaceSlug: input.slug, projectKey: 'OPS', removedAt },
      ],
      [
        `user:${targetId}`,
        PROJECT_REMOVED_EVENT,
        { workspaceSlug: input.slug, projectKey: 'WEB', removedAt },
      ],
    ]);
  });

  it('still announces the other projects when the channels or one project cannot be (UL-300)', async () => {
    const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const setupResult = setup();
    const { service, findBySlug, can, findMemberRole, removeMember, publish } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    setupResult.listChannelIds.mockRejectedValue(new Error('db down'));
    removeMember.mockResolvedValue(removal({ lostProjectKeys: ['not a key', 'WEB'] }));

    await expect(service.removeMember(input.slug, userId, targetId)).resolves.toBeUndefined();

    expect(publish).toHaveBeenCalledExactlyOnceWith(
      `user:${targetId}`,
      PROJECT_REMOVED_EVENT,
      expect.objectContaining({ projectKey: 'WEB' }),
    );
    logError.mockRestore();
  });

  it("tells each member who got a removed admin's channel role, after the removal", async () => {
    const setupResult = setup();
    const { service, findBySlug, can, findMemberRole, removeMember } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    removeMember.mockImplementation(() => {
      expect(setupResult.publish).not.toHaveBeenCalled();
      return Promise.resolve(
        removal({
          handedOver: [
            { channelId: 'channel-a', userId: 'successor-a' },
            { channelId: 'channel-b', userId: 'successor-b' },
          ],
        }),
      );
    });

    await service.removeMember(input.slug, userId, targetId);

    expect(setupResult.publish.mock.calls).toEqual([
      [
        'user:successor-a',
        'channel:changed',
        { workspaceSlug: input.slug, channelId: 'channel-a' },
      ],
      [
        'user:successor-b',
        'channel:changed',
        { workspaceSlug: input.slug, channelId: 'channel-b' },
      ],
    ]);
  });

  it('only logs when the lost channels cannot be worked out: access does not depend on it', async () => {
    const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const setupResult = setup();
    const { service, findBySlug, can, findMemberRole, removeMember } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    removeMember.mockResolvedValue(removal());
    setupResult.listChannelIds.mockRejectedValue(new Error('db down'));

    await expect(service.removeMember(input.slug, userId, targetId)).resolves.toBeUndefined();

    expect(setupResult.publish).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledTimes(1);
    logError.mockRestore();
  });

  it('passes a transactional voice revocation callback to workspace removal (UL-767)', async () => {
    const setupResult = setup();
    const { service, findBySlug, can, findMemberRole, removeMember, voiceRecord } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    removeMember.mockImplementation(async (...args) => {
      const afterRemoved = args[6];
      await afterRemoved?.({} as never, ['channel-a', 'channel-b']);
      return removal();
    });

    await service.removeMember(input.slug, userId, targetId);

    expect(removeMember).toHaveBeenCalledExactlyOnceWith(
      workspace.id,
      targetId,
      'MEMBER',
      userId,
      expect.any(Function),
      expect.any(Function),
      expect.any(Function),
    );
    expect(voiceRecord).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      channelIds: ['channel-a', 'channel-b'],
      userId: targetId,
    });
  });

  it('retries the whole removal with fresh access checks after a 40P01 deadlock', async () => {
    const setupResult = setup();
    const { service, findBySlug, can, findMemberRole, removeMember, publish } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    setupResult.listChannelIds.mockResolvedValue(['channel-a']);
    setupResult.listAllReadableChannelIds
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce([]);
    removeMember.mockRejectedValueOnce(deadlockError()).mockResolvedValueOnce(removal());

    await expect(service.removeMember(input.slug, userId, targetId)).resolves.toBeUndefined();

    expect(removeMember).toHaveBeenCalledTimes(2);
    expect(can).toHaveBeenCalledTimes(4); // workspace.read + workspace.member.remove, twice
    expect(publish).toHaveBeenCalledExactlyOnceWith(`user:${targetId}`, 'channel:removed', {
      channelIds: ['channel-a'],
    });
  });

  it("tells the task readers of every project about the removed member's tasks, after the removal", async () => {
    const setupResult = setup();
    const { service, findBySlug, can, findMemberRole, removeMember, publishToTaskReaders } =
      setupResult;
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    const other = { ...unassignedTask, id: 'task-2', projectId: 'project-ops', projectKey: 'OPS' };
    removeMember.mockRejectedValueOnce(deadlockError()).mockImplementationOnce(() => {
      expect(publishToTaskReaders).not.toHaveBeenCalled();
      return Promise.resolve(removal({ affectedTasks: [unassignedTask, other] }));
    });

    await service.removeMember(input.slug, userId, targetId);

    const payload = (projectKey: string) => ({
      workspaceSlug: input.slug,
      task: { key: `${projectKey}-1`, projectKey, title: 'Task', status: 'TODO' },
      version: 2,
    });
    await vi.waitFor(() => {
      expect(publishToTaskReaders.mock.calls).toEqual([
        [{ projectId: '019a8f00-0000-7000-8000-000000000005' }, TASK_UPDATED_EVENT, payload('WEB')],
        [{ projectId: 'project-ops' }, TASK_UPDATED_EVENT, payload('OPS')],
      ]);
    });
  });

  it("tells the other participant of each of the removed member's DMs, after the removal", async () => {
    const setupResult = setup();
    const { service, findBySlug, can, findMemberRole, removeMember } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    removeMember.mockResolvedValue(removal());
    setupResult.listConversationIds.mockImplementation(() => {
      expect(removeMember).toHaveBeenCalledOnce();
      return Promise.resolve(['dm-1', 'dm-2']);
    });

    await service.removeMember(input.slug, userId, targetId);

    expect(setupResult.listConversationIds).toHaveBeenCalledExactlyOnceWith(workspace.id, targetId);
    expect(setupResult.publishToChannel.mock.calls).toEqual([
      ['dm-1', 'direct-messages:changed', { workspaceSlug: input.slug, channelId: 'dm-1' }],
      ['dm-2', 'direct-messages:changed', { workspaceSlug: input.slug, channelId: 'dm-2' }],
    ]);
  });

  it('only logs when the DMs cannot be read: sending is checked by the server', async () => {
    const logError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const setupResult = setup();
    const { service, findBySlug, can, findMemberRole, removeMember } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    removeMember.mockResolvedValue(removal());
    setupResult.listConversationIds.mockRejectedValue(new Error('db down'));

    await expect(service.removeMember(input.slug, userId, targetId)).resolves.toBeUndefined();

    expect(setupResult.publishToChannel).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledOnce();
    logError.mockRestore();
  });

  it('does not touch rooms when the removal did not happen', async () => {
    const setupResult = setup();
    const { service, findBySlug, can, findMemberRole, removeMember } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue('MEMBER');
    removeMember.mockResolvedValue('conflict');

    await expect(service.removeMember(input.slug, userId, targetId)).rejects.toThrow();
    expect(setupResult.publish).not.toHaveBeenCalled();
    expect(setupResult.publishToChannel).not.toHaveBeenCalled();
  });

  it.each([workspace, null])(
    'returns 404 before looking at the target when the workspace is hidden or absent',
    async (found) => {
      const { service, findBySlug, can, findMemberRole, removeMember } = setup();
      findBySlug.mockResolvedValue(found);
      can.mockResolvedValue(false);

      await expect(service.removeMember(input.slug, userId, targetId)).rejects.toThrow(
        apiError(404, 'workspace.not_found'),
      );
      expect(findMemberRole).not.toHaveBeenCalled();
      expect(removeMember).not.toHaveBeenCalled();
    },
  );

  it('returns 404 when the target is not an active member of this workspace', async () => {
    const { service, findBySlug, can, findMemberRole, removeMember } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    findMemberRole.mockResolvedValue(null);

    await expect(service.removeMember(input.slug, userId, targetId)).rejects.toThrow(
      apiError(404, 'workspace.member_not_found'),
    );
    expect(removeMember).not.toHaveBeenCalled();
  });

  it.each([
    ['an active member', 'OWNER', apiError(403, 'workspace.member_remove_forbidden')],
    // The lists hide them, so the answer is the one about somebody who left (ADR-0002, rule P-4).
    ['a blocked member', null, apiError(404, 'workspace.member_not_found')],
  ] as const)('refuses the removal of %s without the right to it', async (_name, role, error) => {
    const { service, findBySlug, can, findMemberRole, getWorkspaceRole, removeMember } = setup();
    getWorkspaceRole.mockResolvedValue(role);
    findBySlug.mockResolvedValue(workspace);
    can.mockImplementation((_user, permission) => Promise.resolve(permission === 'workspace.read'));
    findMemberRole.mockResolvedValue('OWNER');

    await expect(service.removeMember(input.slug, userId, targetId)).rejects.toThrow(error);
    expect(getWorkspaceRole).toHaveBeenCalledExactlyOnceWith({ id: targetId }, workspace.id);
    expect(removeMember).not.toHaveBeenCalled();
  });

  it.each([
    ['forbidden', 'MEMBER', apiError(403, 'workspace.member_remove_forbidden')],
    ['forbidden', null, apiError(404, 'workspace.member_not_found')],
    [
      'conflict',
      'MEMBER',
      apiError(409, 'workspace.member_changed', {
        message: 'Workspace membership changed concurrently',
      }),
    ],
  ] as const)(
    'maps the %s outcome of the locked re-check for the visible role %s',
    async (outcome, role, error) => {
      const { service, findBySlug, can, findMemberRole, getWorkspaceRole, removeMember } = setup();
      getWorkspaceRole.mockResolvedValue(role);
      findBySlug.mockResolvedValue(workspace);
      can.mockResolvedValue(true);
      findMemberRole.mockResolvedValue('MEMBER');
      removeMember.mockResolvedValue(outcome);

      await expect(service.removeMember(input.slug, userId, targetId)).rejects.toThrow(error);
    },
  );
});

describe('WorkspaceService.changeMemberRole', () => {
  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
  const targetId = '019a8f00-0000-7000-8000-000000000005';
  const updated = { userId: targetId, role: 'ADMIN' as const, user: { name: 'Ada' } };

  it('authorizes with the current and requested roles, then updates from the role it checked', async () => {
    const { service, findBySlug, can, getWorkspaceRole, changeMemberRole } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    getWorkspaceRole.mockResolvedValue('MEMBER');
    changeMemberRole.mockResolvedValue(updated);

    await expect(service.changeMemberRole(input.slug, userId, targetId, 'ADMIN')).resolves.toEqual({
      userId: targetId,
      name: 'Ada',
      role: 'ADMIN',
    });
    expect(getWorkspaceRole).toHaveBeenCalledExactlyOnceWith({ id: targetId }, workspace.id);
    expect(can).toHaveBeenLastCalledWith({ id: userId }, 'workspace.member.role.change', {
      workspaceId: workspace.id,
      targetRole: 'MEMBER',
      newRole: 'ADMIN',
    });
    expect(changeMemberRole).toHaveBeenCalledExactlyOnceWith(
      workspace.id,
      targetId,
      'MEMBER',
      'ADMIN',
      userId,
      expect.any(Function),
    );
  });

  it('returns 403 when the actor lost the right between the check and the update', async () => {
    const { service, findBySlug, can, getWorkspaceRole, changeMemberRole } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    getWorkspaceRole.mockResolvedValue('MEMBER');
    changeMemberRole.mockResolvedValue('forbidden');

    await expect(service.changeMemberRole(input.slug, userId, targetId, 'ADMIN')).rejects.toThrow(
      apiError(403, 'workspace.role_change_forbidden'),
    );
  });

  it.each([workspace, null])(
    'returns 404 before looking at the target when the workspace is hidden or absent',
    async (found) => {
      const { service, findBySlug, can, getWorkspaceRole, changeMemberRole } = setup();
      findBySlug.mockResolvedValue(found);
      can.mockResolvedValue(false);

      await expect(service.changeMemberRole(input.slug, userId, targetId, 'ADMIN')).rejects.toThrow(
        apiError(404, 'workspace.not_found'),
      );
      expect(getWorkspaceRole).not.toHaveBeenCalled();
      expect(changeMemberRole).not.toHaveBeenCalled();
    },
  );

  it('returns 404 when the target is not an active member of this workspace', async () => {
    const { service, findBySlug, can, getWorkspaceRole, changeMemberRole } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    getWorkspaceRole.mockResolvedValue(null);

    await expect(service.changeMemberRole(input.slug, userId, targetId, 'ADMIN')).rejects.toThrow(
      apiError(404, 'workspace.member_not_found'),
    );
    expect(changeMemberRole).not.toHaveBeenCalled();
  });

  it('returns 403 without writing when the access matrix refuses the change', async () => {
    const { service, findBySlug, can, getWorkspaceRole, changeMemberRole } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockImplementation((_user, permission) => Promise.resolve(permission === 'workspace.read'));
    getWorkspaceRole.mockResolvedValue('OWNER');

    await expect(service.changeMemberRole(input.slug, userId, targetId, 'ADMIN')).rejects.toThrow(
      apiError(403, 'workspace.role_change_forbidden'),
    );
    expect(changeMemberRole).not.toHaveBeenCalled();
  });

  it('returns 409 when the role changed between the check and the update', async () => {
    const { service, findBySlug, can, getWorkspaceRole, changeMemberRole } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    getWorkspaceRole.mockResolvedValue('MEMBER');
    changeMemberRole.mockResolvedValue(undefined);

    await expect(service.changeMemberRole(input.slug, userId, targetId, 'ADMIN')).rejects.toThrow(
      apiError(409, 'workspace.member_changed'),
    );
  });
});

describe('WorkspaceService.listInvites', () => {
  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
  const row = {
    id: '019a8f00-0000-7000-8000-000000000101',
    role: 'MEMBER' as const,
    createdAt: new Date('2026-11-26T10:00:00.000Z'),
    expiresAt: new Date('2026-11-27T10:00:00.000Z'),
    createdBy: { id: '019a8f00-0000-7000-8000-000000000102', name: 'Ada' },
  };

  it('returns active invitations as ISO contract rows for an owner', async () => {
    const { service, findBySlug, can, listActiveInvites } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockResolvedValue(true);
    listActiveInvites.mockResolvedValue([row]);

    await expect(service.listInvites(input.slug, userId)).resolves.toEqual([
      {
        ...row,
        createdAt: '2026-11-26T10:00:00.000Z',
        expiresAt: '2026-11-27T10:00:00.000Z',
      },
    ]);
    expect(can).toHaveBeenNthCalledWith(1, { id: userId }, 'workspace.invite.list', {
      workspaceId: workspace.id,
      targetRole: 'MEMBER',
    });
    expect(listActiveInvites).toHaveBeenCalledExactlyOnceWith(workspace.id);
  });

  it('limits to MEMBER invitations by the role read after the list, not before it', async () => {
    const { service, findBySlug, can, listActiveInvites } = setup();
    findBySlug.mockResolvedValue(workspace);
    let owner = true;
    can.mockImplementation((_user, _permission, scope) =>
      Promise.resolve(owner || scope?.targetRole !== 'ADMIN'),
    );
    listActiveInvites.mockImplementation(() => {
      owner = false; // the transfer commits while the rows are read
      const rows = [{ ...row, id: workspace.id, role: 'ADMIN' as const }, row];
      return Promise.resolve(rows) as ReturnType<WorkspaceRepository['listActiveInvites']>;
    });

    const invites = await service.listInvites(input.slug, userId);
    expect(invites.map(({ id }) => id)).toEqual([row.id]);
  });

  it('returns 403 to a visible workspace member and 404 when the workspace is hidden', async () => {
    const { service, findBySlug, can, listActiveInvites } = setup();
    findBySlug.mockResolvedValue(workspace);
    can.mockImplementation((_user, permission) => Promise.resolve(permission === 'workspace.read'));

    await expect(service.listInvites(input.slug, userId)).rejects.toThrow(
      apiError(403, 'invite.list_forbidden'),
    );
    can.mockResolvedValue(false);
    await expect(service.listInvites(input.slug, userId)).rejects.toThrow(
      apiError(404, 'workspace.not_found'),
    );
    expect(listActiveInvites).not.toHaveBeenCalled();
  });
});

describe('WorkspaceService.revokeInvite', () => {
  const invite = {
    id: '019a8f00-0000-7000-8000-000000000101',
    workspaceId: '019a8f00-0000-7000-8000-000000000004',
    role: 'MEMBER' as const,
  };

  it('authorizes with the invitation target role and revokes by invitation ID', async () => {
    const { service, findInviteById, can, revokeInvite } = setup();
    findInviteById.mockResolvedValue(invite);
    can.mockResolvedValue(true);
    revokeInvite.mockResolvedValue(true);

    await expect(service.revokeInvite(invite.id, userId)).resolves.toBeUndefined();
    expect(can).toHaveBeenCalledExactlyOnceWith({ id: userId }, 'workspace.invite.revoke', {
      workspaceId: invite.workspaceId,
      targetRole: 'MEMBER',
    });
    expect(revokeInvite).toHaveBeenCalledExactlyOnceWith(invite, userId, expect.any(Function));
  });

  it('returns 403 when the actor lost the right between the check and the write', async () => {
    const { service, findInviteById, can, revokeInvite } = setup();
    findInviteById.mockResolvedValue(invite);
    can.mockResolvedValue(true);
    revokeInvite.mockResolvedValue(false);

    await expect(service.revokeInvite(invite.id, userId)).rejects.toThrow(
      apiError(403, 'invite.revoke_forbidden'),
    );
  });

  it('returns 404 for an unknown invitation or a workspace the actor cannot read', async () => {
    const { service, findInviteById, can, revokeInvite } = setup();
    findInviteById.mockResolvedValue(null);
    await expect(service.revokeInvite(invite.id, userId)).rejects.toThrow(
      apiError(404, 'invite.not_found'),
    );

    findInviteById.mockResolvedValue(invite);
    can.mockResolvedValue(false);
    await expect(service.revokeInvite(invite.id, userId)).rejects.toThrow(
      apiError(404, 'invite.not_found'),
    );
    expect(revokeInvite).not.toHaveBeenCalled();
  });

  it('returns 403 without writing when the actor sees the workspace but cannot revoke the role', async () => {
    const { service, findInviteById, can, revokeInvite } = setup();
    findInviteById.mockResolvedValue({ ...invite, role: 'ADMIN' });
    can.mockImplementation((_user, permission) => Promise.resolve(permission === 'workspace.read'));

    await expect(service.revokeInvite(invite.id, userId)).rejects.toThrow(
      apiError(403, 'invite.revoke_forbidden'),
    );
    expect(revokeInvite).not.toHaveBeenCalled();
  });
});

describe('WorkspaceService.acceptInvite', () => {
  const workspaceId = '019a8f00-0000-7000-8000-000000000004';
  const activeInvite = {
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
    revokedAt: null,
    createdBy: { deactivatedAt: null },
  };

  function accepting(outcome: 'joined' | 'already_member') {
    const setupResult = setup();
    setupResult.findInvite.mockResolvedValue(
      activeInvite as Awaited<ReturnType<WorkspaceRepository['findInvite']>>,
    );
    setupResult.can.mockResolvedValue(true);
    setupResult.acceptInvite.mockResolvedValue({ workspaceId, workspaceSlug: input.slug, outcome });
    setupResult.listConversationIds.mockResolvedValue(['dm-1']);
    return setupResult;
  }

  it('tells the DMs of a member who joins back that they accept messages again', async () => {
    const { service, listConversationIds, publishToChannel } = accepting('joined');

    await expect(service.acceptInvite('token', userId)).resolves.toEqual({
      workspaceSlug: input.slug,
      outcome: 'joined',
    });

    expect(listConversationIds).toHaveBeenCalledExactlyOnceWith(workspaceId, userId);
    expect(publishToChannel).toHaveBeenCalledExactlyOnceWith('dm-1', 'direct-messages:changed', {
      workspaceSlug: input.slug,
      channelId: 'dm-1',
    });
  });

  it('announces nothing when the user already was a member', async () => {
    const { service, listConversationIds, publishToChannel } = accepting('already_member');

    await expect(service.acceptInvite('token', userId)).resolves.toEqual({
      workspaceSlug: input.slug,
      outcome: 'already_member',
    });

    expect(listConversationIds).not.toHaveBeenCalled();
    expect(publishToChannel).not.toHaveBeenCalled();
  });
});

describe('WorkspaceService.addProjectMember', () => {
  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
  const project = {
    id: '019a8f00-0000-7000-8000-000000000005',
    key: 'WEB',
    name: 'Website',
    description: '',
  };
  const targetId = '019a8f00-0000-7000-8000-000000000006';

  it('adds the target as MEMBER and announces project:added to them', async () => {
    const { service, findBySlug, findProjectByKey, can, addProjectMember, publish } = setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    addProjectMember.mockResolvedValue({
      userId: targetId,
      name: 'Ada',
      addedAt: new Date('2026-12-21T10:00:01.000Z'),
    });

    await expect(
      service.addProjectMember(input.slug, project.key, userId, targetId),
    ).resolves.toEqual({
      userId: targetId,
      name: 'Ada',
      avatarUrl: null,
      role: 'MEMBER',
    });

    expect(findProjectByKey).toHaveBeenCalledExactlyOnceWith(workspace.id, project.key);
    expect(can).toHaveBeenLastCalledWith({ id: userId }, 'project.member.add', {
      workspaceId: workspace.id,
      projectId: project.id,
    });
    expect(addProjectMember).toHaveBeenCalledExactlyOnceWith(
      workspace.id,
      project.id,
      userId,
      targetId.toLowerCase(),
      expect.any(Function),
      expect.any(Function),
    );
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      `user:${targetId.toLowerCase()}`,
      PROJECT_ADDED_EVENT,
      { workspaceSlug: input.slug, projectKey: project.key, addedAt: '2026-12-21T10:00:01.000Z' },
    );
  });

  it('does not call the repository when the actor cannot manage members', async () => {
    const { service, findBySlug, findProjectByKey, can, addProjectMember, publish } = setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockImplementation((_user, permission) => Promise.resolve(permission === 'project.read'));

    await expect(
      service.addProjectMember(input.slug, project.key, userId, targetId),
    ).rejects.toThrow(apiError(403, 'project.member_add_forbidden'));
    expect(addProjectMember).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ['not_found', apiError(404, 'project.not_found')],
    ['forbidden', apiError(403, 'project.member_add_forbidden')],
    ['target_not_member', apiError(404, 'workspace.member_not_found')],
    ['already_member', apiError(409, 'project.already_member')],
  ] as const)('maps the %s outcome to its HTTP error', async (outcome, error) => {
    const { service, findBySlug, findProjectByKey, can, addProjectMember, publish } = setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    addProjectMember.mockResolvedValue(outcome);

    await expect(
      service.addProjectMember(input.slug, project.key, userId, targetId),
    ).rejects.toThrow(error);
    expect(publish).not.toHaveBeenCalled();
  });

  it('does not publish when the project:added payload cannot be parsed', async () => {
    const { service, findBySlug, findProjectByKey, can, addProjectMember, publish } = setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    addProjectMember.mockResolvedValue({
      userId: targetId,
      name: 'Ada',
      addedAt: new Date('2026-12-21T10:00:01.000Z'),
    });

    await expect(
      service.addProjectMember(input.slug, 'bad key', userId, targetId),
    ).resolves.toEqual(
      ProjectMemberSchema.parse({ userId: targetId, name: 'Ada', avatarUrl: null, role: 'MEMBER' }),
    );
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('WorkspaceService.changeProjectMemberRole', () => {
  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
  const project = {
    id: '019a8f00-0000-7000-8000-000000000005',
    key: 'WEB',
    name: 'Website',
    description: '',
  };
  const targetId = '019a8f00-0000-7000-8000-000000000006';
  const member = { userId: targetId, name: 'Ada', avatarUrl: null, role: 'ADMIN' };

  it('changes the role, re-checks under the lock and announces project:changed', async () => {
    const { service, findBySlug, findProjectByKey, can, changeProjectMemberRole, publish } =
      setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    changeProjectMemberRole.mockResolvedValue({
      userId: targetId,
      name: 'Ada',
      role: 'ADMIN',
      changed: true,
    });

    await expect(
      service.changeProjectMemberRole(input.slug, project.key, userId, targetId, 'ADMIN'),
    ).resolves.toEqual(member);

    expect(can).toHaveBeenLastCalledWith({ id: userId }, 'project.member.role.change', {
      workspaceId: workspace.id,
      projectId: project.id,
    });
    expect(changeProjectMemberRole).toHaveBeenCalledExactlyOnceWith(
      workspace.id,
      project.id,
      userId,
      targetId.toLowerCase(),
      'ADMIN',
      expect.any(Function),
    );
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      `user:${targetId.toLowerCase()}`,
      PROJECT_CHANGED_EVENT,
      { workspaceSlug: input.slug, projectKey: project.key },
    );
  });

  it('retries the whole change with fresh access checks after a 40P01 deadlock (UL-821)', async () => {
    const { service, findBySlug, findProjectByKey, can, changeProjectMemberRole, publish } =
      setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    changeProjectMemberRole.mockRejectedValueOnce(deadlockError()).mockResolvedValueOnce({
      userId: targetId,
      name: 'Ada',
      role: 'ADMIN',
      changed: true,
    });

    await expect(
      service.changeProjectMemberRole(input.slug, project.key, userId, targetId, 'ADMIN'),
    ).resolves.toEqual(member);

    expect(changeProjectMemberRole).toHaveBeenCalledTimes(2);
    expect(
      can.mock.calls.filter(([, permission]) => permission === 'project.member.role.change'),
    ).toHaveLength(2);
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      `user:${targetId.toLowerCase()}`,
      PROJECT_CHANGED_EVENT,
      { workspaceSlug: input.slug, projectKey: project.key },
    );
  });

  it('re-checks the right under the lock with AccessService.canUpdateProject (UL-821)', async () => {
    const setupResult = setup();
    const { service, findBySlug, findProjectByKey, can, changeProjectMemberRole } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    changeProjectMemberRole.mockResolvedValue('forbidden');

    await expect(
      service.changeProjectMemberRole(input.slug, project.key, userId, targetId, 'ADMIN'),
    ).rejects.toThrow(apiError(403, 'project.member_role_change_forbidden'));

    const canUpdate = changeProjectMemberRole.mock.calls[0]![5];
    setupResult.canUpdateProject.mockReturnValueOnce(false).mockReturnValueOnce(true);
    expect(canUpdate('MEMBER', 'MEMBER')).toBe(false);
    expect(canUpdate('MEMBER', 'ADMIN')).toBe(true);
    expect(setupResult.canUpdateProject.mock.calls).toEqual([
      ['MEMBER', 'MEMBER'],
      ['MEMBER', 'ADMIN'],
    ]);
  });

  it('does not call the repository when the actor cannot change roles', async () => {
    const { service, findBySlug, findProjectByKey, can, changeProjectMemberRole, publish } =
      setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockImplementation((_user, permission) => Promise.resolve(permission === 'project.read'));

    await expect(
      service.changeProjectMemberRole(input.slug, project.key, userId, targetId, 'ADMIN'),
    ).rejects.toThrow(apiError(403, 'project.member_role_change_forbidden'));
    expect(changeProjectMemberRole).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ['not_found', apiError(404, 'project.not_found')],
    ['forbidden', apiError(403, 'project.member_role_change_forbidden')],
    ['member_not_found', apiError(404, 'project.member_not_found')],
  ] as const)('maps the %s outcome to its HTTP error', async (outcome, error) => {
    const { service, findBySlug, findProjectByKey, can, changeProjectMemberRole, publish } =
      setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    changeProjectMemberRole.mockResolvedValue(outcome);

    await expect(
      service.changeProjectMemberRole(input.slug, project.key, userId, targetId, 'ADMIN'),
    ).rejects.toThrow(error);
    expect(publish).not.toHaveBeenCalled();
  });

  it('returns the member without an event when the role is already set', async () => {
    const { service, findBySlug, findProjectByKey, can, changeProjectMemberRole, publish } =
      setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    changeProjectMemberRole.mockResolvedValue({
      userId: targetId,
      name: 'Ada',
      role: 'ADMIN',
      changed: false,
    });

    await expect(
      service.changeProjectMemberRole(input.slug, project.key, userId, targetId, 'ADMIN'),
    ).resolves.toEqual(member);
    expect(publish).not.toHaveBeenCalled();
  });

  it('does not publish when the project:changed payload cannot be parsed', async () => {
    const { service, findBySlug, findProjectByKey, can, changeProjectMemberRole, publish } =
      setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    changeProjectMemberRole.mockResolvedValue({
      userId: targetId,
      name: 'Ada',
      role: 'ADMIN',
      changed: true,
    });

    await expect(
      service.changeProjectMemberRole(input.slug, 'bad key', userId, targetId, 'ADMIN'),
    ).resolves.toEqual(member);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('WorkspaceService.removeProjectMember', () => {
  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
  const project = {
    id: '019a8f00-0000-7000-8000-000000000005',
    key: 'WEB',
    name: 'Website',
    description: '',
  };
  const targetId = '019a8f00-0000-7000-8000-000000000006';

  it('removes the target and announces project:removed and channel:removed', async () => {
    const setupResult = setup();
    const {
      service,
      findBySlug,
      findProjectByKey,
      can,
      removeProjectMember,
      publish,
      publishToTaskReaders,
    } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    removeProjectMember.mockResolvedValue({
      readableChannelIds: ['channel-a', 'channel-b'],
      handedOver: [{ channelId: 'channel-x', userId: 'successor' }],
      affectedTasks: [unassignedTask],
      removedAt: new Date('2026-12-21T10:00:00.000Z'),
    });
    setupResult.listChannelIds.mockResolvedValue(['channel-a', 'channel-b', 'channel-c']);
    setupResult.listAllReadableChannelIds
      .mockResolvedValueOnce(['channel-a', 'channel-b'])
      .mockResolvedValueOnce([]);

    await expect(
      service.removeProjectMember(input.slug, project.key, userId, targetId),
    ).resolves.toBeUndefined();

    expect(can).toHaveBeenLastCalledWith({ id: userId }, 'project.member.remove', {
      workspaceId: workspace.id,
      projectId: project.id,
    });
    expect(removeProjectMember).toHaveBeenCalledExactlyOnceWith(
      workspace.id,
      project.id,
      userId,
      targetId.toLowerCase(),
      'admin_remove',
      expect.any(Function),
      expect.any(Function),
    );
    expect(publish.mock.calls).toEqual([
      [
        `user:${targetId.toLowerCase()}`,
        'channel:removed',
        { channelIds: ['channel-a', 'channel-b'] },
      ],
      ['user:successor', 'channel:changed', { workspaceSlug: input.slug, channelId: 'channel-x' }],
      [
        `user:${targetId.toLowerCase()}`,
        PROJECT_REMOVED_EVENT,
        {
          workspaceSlug: input.slug,
          projectKey: project.key,
          removedAt: '2026-12-21T10:00:00.000Z',
        },
      ],
    ]);
    await vi.waitFor(() => {
      expect(publishToTaskReaders).toHaveBeenCalledExactlyOnceWith(
        { projectId: project.id },
        TASK_UPDATED_EVENT,
        {
          workspaceSlug: input.slug,
          task: {
            key: 'WEB-1',
            projectKey: project.key,
            title: 'Task',
            status: 'TODO',
          },
          version: 2,
        },
      );
    });
  });

  it('announces a channel created after the first read, which only the transaction saw', async () => {
    const setupResult = setup();
    const { service, findBySlug, findProjectByKey, can, removeProjectMember, publish } =
      setupResult;
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    removeProjectMember.mockResolvedValue({
      readableChannelIds: ['channel-a', 'channel-new'],
      handedOver: [],
      affectedTasks: [],
      removedAt: new Date('2026-12-21T10:00:00.000Z'),
    });
    setupResult.listChannelIds.mockResolvedValue([]);
    setupResult.listAllReadableChannelIds
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce([]);

    await service.removeProjectMember(input.slug, project.key, userId, targetId);

    // A PRIVATE channel the target was never in stays unnamed.
    expect(publish).toHaveBeenCalledWith(`user:${targetId.toLowerCase()}`, 'channel:removed', {
      channelIds: ['channel-a', 'channel-new'],
    });
  });

  it('passes a transactional voice revocation callback to project removal (UL-767)', async () => {
    const setupResult = setup();
    const { service, findBySlug, findProjectByKey, can, removeProjectMember, voiceRecord } =
      setupResult;
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    removeProjectMember.mockImplementation(async (...args) => {
      await args[6]?.({} as never, ['channel-a', 'channel-b']);
      return {
        readableChannelIds: ['channel-a'],
        handedOver: [],
        affectedTasks: [],
        removedAt: new Date('2026-12-21T10:00:00.000Z'),
      };
    });
    setupResult.listAllReadableChannelIds
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce([]);

    await service.removeProjectMember(input.slug, project.key, userId, targetId);

    expect(voiceRecord).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      channelIds: ['channel-a', 'channel-b'],
      userId: targetId.toLowerCase(),
    });
  });

  it('retries the whole removal (access checks included) after a 40P01 and publishes once', async () => {
    const setupResult = setup();
    const { service, findBySlug, findProjectByKey, can, removeProjectMember, publish } =
      setupResult;
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    setupResult.listChannelIds.mockResolvedValue(['channel-a']);
    setupResult.listAllReadableChannelIds
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce([]);
    removeProjectMember.mockRejectedValueOnce(deadlockError()).mockResolvedValueOnce({
      readableChannelIds: ['channel-a'],
      handedOver: [],
      affectedTasks: [],
      removedAt: new Date('2026-12-21T10:00:00.000Z'),
    });

    await expect(
      service.removeProjectMember(input.slug, project.key, userId, targetId),
    ).resolves.toBeUndefined();

    expect(removeProjectMember).toHaveBeenCalledTimes(2);
    expect(can).toHaveBeenCalledTimes(4); // project.read + project.member.remove, twice
    expect(publish).toHaveBeenCalledTimes(2); // channel:removed + project:removed, once each
  });

  it('does not publish when the actor cannot remove project members', async () => {
    const { service, findBySlug, findProjectByKey, can, removeProjectMember, publish } = setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockImplementation((_user, permission) => Promise.resolve(permission === 'project.read'));

    await expect(
      service.removeProjectMember(input.slug, project.key, userId, targetId),
    ).rejects.toThrow(apiError(403, 'project.member_remove_forbidden'));
    expect(removeProjectMember).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ['not_found', apiError(404, 'project.not_found')],
    ['forbidden', apiError(403, 'project.member_remove_forbidden')],
    ['member_not_found', apiError(404, 'project.member_not_found')],
  ] as const)('maps the %s outcome to its HTTP error', async (outcome, error) => {
    const { service, findBySlug, findProjectByKey, can, removeProjectMember, publish } = setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    removeProjectMember.mockResolvedValue(outcome);

    await expect(
      service.removeProjectMember(input.slug, project.key, userId, targetId),
    ).rejects.toThrow(error);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('WorkspaceService.leaveProject', () => {
  const workspace = { id: '019a8f00-0000-7000-8000-000000000004', ...input };
  const project = {
    id: '019a8f00-0000-7000-8000-000000000005',
    key: 'WEB',
    name: 'Website',
    description: '',
  };

  it('leaves and announces project:removed to the actor', async () => {
    const setupResult = setup();
    const {
      service,
      findBySlug,
      findProjectByKey,
      can,
      removeProjectMember,
      publish,
      publishToTaskReaders,
    } = setupResult;
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    removeProjectMember.mockResolvedValue({
      readableChannelIds: ['channel-a'],
      handedOver: [],
      affectedTasks: [unassignedTask],
      removedAt: new Date('2026-12-21T10:00:00.000Z'),
    });
    setupResult.listChannelIds.mockResolvedValue(['channel-a', 'channel-b']);
    setupResult.listAllReadableChannelIds
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce([]);

    await expect(service.leaveProject(input.slug, project.key, userId)).resolves.toBeUndefined();

    expect(can).toHaveBeenLastCalledWith({ id: userId }, 'project.leave', {
      workspaceId: workspace.id,
      projectId: project.id,
    });
    expect(removeProjectMember).toHaveBeenCalledExactlyOnceWith(
      workspace.id,
      project.id,
      userId.toLowerCase(),
      userId.toLowerCase(),
      'self_leave',
      expect.any(Function),
      expect.any(Function),
    );
    expect(publish).toHaveBeenLastCalledWith(
      `user:${userId.toLowerCase()}`,
      PROJECT_REMOVED_EVENT,
      { workspaceSlug: input.slug, projectKey: project.key, removedAt: '2026-12-21T10:00:00.000Z' },
    );
    await vi.waitFor(() => {
      expect(publishToTaskReaders).toHaveBeenCalledExactlyOnceWith(
        { projectId: project.id },
        TASK_UPDATED_EVENT,
        {
          workspaceSlug: input.slug,
          task: {
            key: 'WEB-1',
            projectKey: project.key,
            title: 'Task',
            status: 'TODO',
          },
          version: 2,
        },
      );
    });
  });

  it('passes a transactional voice revocation callback on project leave', async () => {
    const setupResult = setup();
    const { service, findBySlug, findProjectByKey, can, removeProjectMember, voiceRecord } =
      setupResult;
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    removeProjectMember.mockImplementation(async (...args) => {
      await args[6]?.({} as never, ['channel-a']);
      return {
        readableChannelIds: ['channel-a'],
        handedOver: [],
        affectedTasks: [],
        removedAt: new Date('2026-12-21T10:00:00.000Z'),
      };
    });
    setupResult.listAllReadableChannelIds
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce([]);

    await service.leaveProject(input.slug, project.key, userId);

    expect(voiceRecord).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      channelIds: ['channel-a'],
      userId: userId.toLowerCase(),
    });
  });

  it('retries a deadlocked leave with repeated access checks', async () => {
    const setupResult = setup();
    const { service, findBySlug, findProjectByKey, can, removeProjectMember, publish } =
      setupResult;
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    setupResult.listChannelIds.mockResolvedValue(['channel-a']);
    setupResult.listAllReadableChannelIds
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce(['channel-a'])
      .mockResolvedValueOnce([]);
    removeProjectMember.mockRejectedValueOnce(deadlockError()).mockResolvedValueOnce({
      readableChannelIds: ['channel-a'],
      handedOver: [],
      affectedTasks: [],
      removedAt: new Date('2026-12-21T10:00:00.000Z'),
    });

    await expect(service.leaveProject(input.slug, project.key, userId)).resolves.toBeUndefined();

    expect(removeProjectMember).toHaveBeenCalledTimes(2);
    expect(can).toHaveBeenCalledTimes(4); // project.read + project.leave, twice
    expect(publish).toHaveBeenCalledTimes(2); // channel:removed + project:removed, once each
  });

  it('gives up after the bounded deadlock retries and publishes nothing', async () => {
    const { service, findBySlug, findProjectByKey, can, removeProjectMember, publish } = setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    removeProjectMember.mockRejectedValue(deadlockError());

    await expect(service.leaveProject(input.slug, project.key, userId)).rejects.toMatchObject({
      code: 'P2010',
    });

    expect(removeProjectMember).toHaveBeenCalledTimes(4);
    expect(publish).not.toHaveBeenCalled();
  });

  it('returns 403 without writing when the actor cannot leave the project', async () => {
    const { service, findBySlug, findProjectByKey, can, removeProjectMember, publish } = setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockImplementation((_user, permission) => Promise.resolve(permission === 'project.read'));

    await expect(service.leaveProject(input.slug, project.key, userId)).rejects.toThrow(
      apiError(403, 'project.leave_forbidden'),
    );
    expect(removeProjectMember).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ['not_found', apiError(404, 'project.not_found')],
    ['forbidden', apiError(403, 'project.leave_forbidden')],
    ['member_not_found', apiError(404, 'project.member_not_found')],
  ] as const)('maps the %s outcome to its HTTP error', async (outcome, error) => {
    const { service, findBySlug, findProjectByKey, can, removeProjectMember, publish } = setup();
    findBySlug.mockResolvedValue(workspace);
    findProjectByKey.mockResolvedValue(project);
    can.mockResolvedValue(true);
    removeProjectMember.mockResolvedValue(outcome);

    await expect(service.leaveProject(input.slug, project.key, userId)).rejects.toThrow(error);
    expect(publish).not.toHaveBeenCalled();
  });
});
