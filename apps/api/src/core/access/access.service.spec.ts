import { NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WsRole } from '../../generated/prisma/enums.js';
import type { AccessRepository } from './access.repository.js';
import {
  AccessService,
  type ChannelAccess,
  type MessageSendFacts,
  type Permission,
} from './access.service.js';
import { platformRoles } from './platform-permissions.js';
import { ActorContext } from './actor-context.js';

const { OWNER, ADMIN, MEMBER } = WsRole;
const user = { id: 'actor' };
const workspaceId = 'workspace';
const scope = { workspaceId };

describe('AccessService', () => {
  const repository = {
    findWorkspaceRole: vi.fn<AccessRepository['findWorkspaceRole']>(),
    isActiveUser: vi.fn<AccessRepository['isActiveUser']>(),
    findProjectRole: vi.fn<AccessRepository['findProjectRole']>(),
    findChannel: vi.fn<AccessRepository['findChannel']>(),
    findChannelRole: vi.fn<AccessRepository['findChannelRole']>(),
    listReadableChannelIds: vi.fn<AccessRepository['listReadableChannelIds']>(),
    listAllReadableChannelIds: vi.fn<AccessRepository['listAllReadableChannelIds']>(),
    listMemberProjectIds: vi.fn<AccessRepository['listMemberProjectIds']>(),
    findPlatformAccount: vi.fn<AccessRepository['findPlatformAccount']>(),
    findRepoFacts: vi.fn<AccessRepository['findRepoFacts']>(),
    listRepoViewerIds: vi.fn<AccessRepository['listRepoViewerIds']>(),
    listProjectRoles: vi.fn<AccessRepository['listProjectRoles']>(),
  };
  const service = new AccessService(repository as unknown as AccessRepository);

  beforeEach(() => {
    repository.findWorkspaceRole.mockReset().mockResolvedValue(null);
    repository.isActiveUser.mockReset().mockResolvedValue(true);
    repository.findProjectRole.mockReset().mockResolvedValue(null);
    repository.findChannel.mockReset().mockResolvedValue(null);
    repository.findChannelRole.mockReset().mockResolvedValue(null);
    repository.listReadableChannelIds.mockReset().mockResolvedValue([]);
    repository.listAllReadableChannelIds.mockReset().mockResolvedValue([]);
    repository.listMemberProjectIds.mockReset().mockResolvedValue([]);
    repository.findPlatformAccount.mockReset().mockResolvedValue(null);
    repository.findRepoFacts.mockReset().mockResolvedValue(null);
    repository.listRepoViewerIds.mockReset().mockResolvedValue([]);
    repository.listProjectRoles.mockReset().mockResolvedValue([]);
  });

  describe('platformAccess (ADR-0007 §2)', () => {
    const twoFactorOn = new Date('2026-12-01T00:00:00Z');
    const sessionId = 'session';
    const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);

    it('grants every platform permission to PLATFORM_ADMIN with 2FA on in Admin Mode', async () => {
      repository.findPlatformAccount.mockResolvedValue({
        platformRole: 'PLATFORM_ADMIN',
        totpEnabledAt: twoFactorOn,
        adminModeUntil: inAnHour(),
      });
      for (const permission of Object.keys(platformRoles)) {
        await expect(service.platformAccess(user, permission, { sessionId })).resolves.toBe(
          'granted',
        );
      }
      expect(repository.findPlatformAccount).toHaveBeenCalledWith(user.id, sessionId);
    });

    it('asks for Admin Mode when the session never opened it (ADR-0007 §4)', async () => {
      repository.findPlatformAccount.mockResolvedValue({
        platformRole: 'PLATFORM_ADMIN',
        totpEnabledAt: twoFactorOn,
        adminModeUntil: null,
      });
      await expect(
        service.platformAccess(user, 'platform.settings.read', { sessionId }),
      ).resolves.toBe('admin_mode_required');
    });

    it('asks for Admin Mode again once the hour is over', async () => {
      vi.useFakeTimers({ now: new Date('2026-12-10T10:00:00Z') });
      try {
        repository.findPlatformAccount.mockResolvedValue({
          platformRole: 'PLATFORM_ADMIN',
          totpEnabledAt: twoFactorOn,
          adminModeUntil: new Date('2026-12-10T11:00:00Z'),
        });
        await expect(
          service.platformAccess(user, 'platform.settings.read', { sessionId }),
        ).resolves.toBe('granted');
        vi.setSystemTime(new Date('2026-12-10T11:00:00Z'));
        await expect(
          service.platformAccess(user, 'platform.settings.read', { sessionId }),
        ).resolves.toBe('admin_mode_required');
      } finally {
        vi.useRealTimers();
      }
    });

    it('lets the mode routes through without Admin Mode, but never without 2FA', async () => {
      repository.findPlatformAccount.mockResolvedValue({
        platformRole: 'PLATFORM_ADMIN',
        totpEnabledAt: twoFactorOn,
        adminModeUntil: null,
      });
      await expect(
        service.platformAccess(user, 'platform.admin_mode', { sessionId, adminMode: 'optional' }),
      ).resolves.toBe('granted');
      repository.findPlatformAccount.mockResolvedValue({
        platformRole: 'PLATFORM_ADMIN',
        totpEnabledAt: null,
        adminModeUntil: null,
      });
      await expect(
        service.platformAccess(user, 'platform.admin_mode', { sessionId, adminMode: 'optional' }),
      ).resolves.toBe('two_factor_required');
    });

    it('hides the route from an ordinary or deactivated account', async () => {
      repository.findPlatformAccount.mockResolvedValue({
        platformRole: null,
        totpEnabledAt: twoFactorOn,
        adminModeUntil: inAnHour(),
      });
      await expect(service.platformAccess(user, 'platform.settings.read')).resolves.toBe('hidden');
      // The repository answers null for a deactivated account (P-2).
      repository.findPlatformAccount.mockResolvedValue(null);
      await expect(service.platformAccess(user, 'platform.settings.read')).resolves.toBe('hidden');
    });

    it('hides an unknown permission without reading the account (deny by default)', async () => {
      await expect(service.platformAccess(user, 'platform.everything')).resolves.toBe('hidden');
      await expect(service.platformAccess(user, 'workspace.read')).resolves.toBe('hidden');
      expect(repository.findPlatformAccount).not.toHaveBeenCalled();
    });

    it('asks a role holder without 2FA to turn it on', async () => {
      repository.findPlatformAccount.mockResolvedValue({
        platformRole: 'PLATFORM_ADMIN',
        totpEnabledAt: null,
        adminModeUntil: inAnHour(),
      });
      await expect(service.platformAccess(user, 'platform.settings.read')).resolves.toBe(
        'two_factor_required',
      );
    });

    it('gives a platform role nothing at the workspace level', async () => {
      repository.findPlatformAccount.mockResolvedValue({
        platformRole: 'PLATFORM_ADMIN',
        totpEnabledAt: twoFactorOn,
        adminModeUntil: inAnHour(),
      });
      await expect(service.can(user, 'workspace.read', scope)).resolves.toBe(false);
      await expect(service.can(user, 'channel.read', { channelId: 'channel' })).resolves.toBe(
        false,
      );
    });
  });

  it('looks up the role for the given user and workspace', async () => {
    repository.findWorkspaceRole.mockResolvedValue(ADMIN);
    await expect(service.getWorkspaceRole(user, workspaceId)).resolves.toBe(ADMIN);
    expect(repository.findWorkspaceRole).toHaveBeenCalledWith(user.id, workspaceId);
  });

  const matrix = [
    ['workspace.read', {}, true, true, true],
    ['workspace.update', {}, true, true, false],
    ['workspace.member.list', {}, true, true, true],
    ['workspace.member.remove', { targetRole: MEMBER }, true, true, false],
    ['workspace.member.role.change', { targetRole: MEMBER, newRole: ADMIN }, true, false, false],
    ['workspace.ownership.transfer', { targetUserId: 'target' }, true, false, false],
    ['workspace.leave', {}, false, true, true],
    ['workspace.invite.create', { targetRole: MEMBER }, true, true, false],
    ['workspace.invite.list', { targetRole: MEMBER }, true, true, false],
    ['workspace.invite.revoke', { targetRole: MEMBER }, true, true, false],
    ['project.create', {}, true, true, false],
  ] as const satisfies readonly (readonly [Permission, object, boolean, boolean, boolean])[];

  it.each(matrix)(
    '%s follows the role matrix',
    async (permission, context, owner, admin, member) => {
      const cases = [
        [OWNER, owner],
        [ADMIN, admin],
        [MEMBER, member],
      ] as const;
      for (const [role, allowed] of cases) {
        repository.findWorkspaceRole.mockImplementation((id) =>
          Promise.resolve(id === user.id ? role : MEMBER),
        );
        await expect(service.can(user, permission, { ...scope, ...context })).resolves.toBe(
          allowed,
        );
      }
    },
  );

  it.each([
    [OWNER, ADMIN, true],
    [OWNER, OWNER, false],
    [ADMIN, ADMIN, false],
    [ADMIN, OWNER, false],
  ] as const)('allows %s to remove %s: %s', async (role, targetRole, expected) => {
    repository.findWorkspaceRole.mockResolvedValue(role);
    await expect(
      service.can(user, 'workspace.member.remove', { ...scope, targetRole }),
    ).resolves.toBe(expected);
  });

  it('decides project creation from the given role alone, for the check under the row lock', () => {
    expect([OWNER, ADMIN, MEMBER, null].map((role) => service.canCreateProject(role))).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it('decides a workspace update from the given role alone, for the check under the row lock', () => {
    expect([OWNER, ADMIN, MEMBER, null].map((role) => service.canUpdateWorkspace(role))).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it('decides invite creation from the given roles alone, for the check under the row lock', () => {
    const allowed = [OWNER, ADMIN, MEMBER, null].flatMap((role) =>
      [OWNER, ADMIN, MEMBER, undefined]
        .filter((targetRole) => service.canCreateInvite(role, targetRole))
        .map((targetRole) => `${String(role)} invites ${String(targetRole)}`),
    );
    expect(allowed).toEqual([
      'OWNER invites ADMIN',
      'OWNER invites MEMBER',
      'ADMIN invites MEMBER',
    ]);
    expect(repository.findWorkspaceRole).not.toHaveBeenCalled();
  });

  it('decides a role change and an invite revocation from the given roles alone', () => {
    const changes = [OWNER, ADMIN, MEMBER, null].flatMap((actorRole) =>
      [OWNER, ADMIN, MEMBER].flatMap((from) =>
        [OWNER, ADMIN, MEMBER]
          .filter((to) => service.canChangeWorkspaceMemberRole(actorRole, from, to))
          .map((to) => `${String(actorRole)}: ${from} to ${to}`),
      ),
    );
    expect(changes).toEqual(['OWNER: ADMIN to MEMBER', 'OWNER: MEMBER to ADMIN']);
    const revocations = [OWNER, ADMIN, MEMBER, null].flatMap((role) =>
      [OWNER, ADMIN, MEMBER, undefined]
        .filter((targetRole) => service.canRevokeInvite(role, targetRole))
        .map((targetRole) => `${String(role)} revokes ${String(targetRole)}`),
    );
    expect(revocations).toEqual([
      'OWNER revokes ADMIN',
      'OWNER revokes MEMBER',
      'ADMIN revokes MEMBER',
    ]);
  });

  it('decides a removal from the given roles alone, for the check under the row lock', () => {
    const allowed = [OWNER, ADMIN, MEMBER, null].flatMap((actorRole) =>
      [OWNER, ADMIN, MEMBER, undefined]
        .filter((targetRole) => service.canRemoveWorkspaceMember(actorRole, targetRole))
        .map((targetRole) => `${String(actorRole)} removes ${String(targetRole)}`),
    );
    expect(allowed).toEqual([
      'OWNER removes ADMIN',
      'OWNER removes MEMBER',
      'ADMIN removes MEMBER',
    ]);
    expect(repository.findWorkspaceRole).not.toHaveBeenCalled();
  });

  it.each([
    [ADMIN, MEMBER, true],
    [MEMBER, OWNER, false],
    [OWNER, ADMIN, false],
  ] as const)('allows OWNER to change %s to %s: %s', async (targetRole, newRole, expected) => {
    repository.findWorkspaceRole.mockResolvedValue(OWNER);
    await expect(
      service.can(user, 'workspace.member.role.change', { ...scope, targetRole, newRole }),
    ).resolves.toBe(expected);
  });

  it.each(['workspace.invite.create', 'workspace.invite.list', 'workspace.invite.revoke'])(
    '%s limits invitations by target role',
    async (permission) => {
      repository.findWorkspaceRole.mockResolvedValue(ADMIN);
      await expect(service.can(user, permission, { ...scope, targetRole: ADMIN })).resolves.toBe(
        false,
      );
      repository.findWorkspaceRole.mockResolvedValue(OWNER);
      await expect(service.can(user, permission, { ...scope, targetRole: ADMIN })).resolves.toBe(
        true,
      );
    },
  );

  it('requires an active target membership in the same workspace for ownership transfer', async () => {
    repository.findWorkspaceRole.mockResolvedValueOnce(OWNER).mockResolvedValueOnce(null);
    await expect(
      service.can(user, 'workspace.ownership.transfer', { ...scope, targetUserId: 'target' }),
    ).resolves.toBe(false);
    expect(repository.findWorkspaceRole).toHaveBeenLastCalledWith('target', workspaceId);
  });

  it('denies absent membership, missing context and unknown permissions', async () => {
    await expect(service.can(user, 'workspace.read', scope)).resolves.toBe(false);
    repository.findWorkspaceRole.mockResolvedValue(OWNER);
    await expect(service.can(user, 'workspace.update')).resolves.toBe(false);
    await expect(service.can(user, 'workspace.member.remove', scope)).resolves.toBe(false);
    await expect(service.can(user, 'toString', scope)).resolves.toBe(false);
  });

  it.each([
    [OWNER, null, 'all', true],
    [ADMIN, null, 'all', true],
    [MEMBER, 'ADMIN', 'member', true],
    [MEMBER, 'MEMBER', 'member', true],
    [MEMBER, null, 'member', false],
    // A project_members row left behind does not outlive the workspace membership.
    [null, 'ADMIN', null, false],
  ] as const)(
    'project.read for workspace role %s and project role %s: scope %s, allowed %s',
    async (role, projectRole, visibility, allowed) => {
      repository.findWorkspaceRole.mockResolvedValue(role);
      repository.findProjectRole.mockResolvedValue(projectRole);
      const projectScope = { ...scope, projectId: 'project' };

      await expect(service.projectReadScope(user, workspaceId)).resolves.toBe(visibility);
      expect(service.projectReadScopeOf(role)).toBe(visibility);
      await expect(service.can(user, 'project.read', projectScope)).resolves.toBe(allowed);
      if (role === MEMBER) {
        expect(repository.findProjectRole).toHaveBeenCalledWith(user.id, workspaceId, 'project');
      }
    },
  );

  it('lists the readable projects by the rule of project.read, in one read (UL-1068)', async () => {
    const facts = (
      [
        ['owner', OWNER, null],
        ['admin', ADMIN, null],
        ['member-in', MEMBER, 'MEMBER'],
        ['member-out', MEMBER, null],
        // A project_members row left behind does not outlive the workspace membership.
        ['left', null, 'ADMIN'],
      ] as const
    ).map(([projectId, workspaceRole, projectRole]) => ({ projectId, workspaceRole, projectRole }));
    const ids = facts.map(({ projectId }) => projectId);
    repository.listProjectRoles.mockResolvedValue(facts);

    await expect(service.listReadableProjectIds(user, ids)).resolves.toEqual([
      'owner',
      'admin',
      'member-in',
    ]);
    expect(repository.listProjectRoles).toHaveBeenCalledExactlyOnceWith(user.id, ids);
  });

  it.each([
    [OWNER, null, true],
    [ADMIN, null, true],
    [MEMBER, 'ADMIN', true],
    [MEMBER, 'MEMBER', false],
    [MEMBER, null, false],
    [null, 'ADMIN', false],
  ] as const)(
    'project.update and project.standup.manage for workspace role %s and project role %s: allowed %s',
    async (role, projectRole, allowed) => {
      repository.findWorkspaceRole.mockResolvedValue(role);
      repository.findProjectRole.mockResolvedValue(projectRole);
      const projectScope = { ...scope, projectId: 'project' };
      await expect(service.can(user, 'project.update', projectScope)).resolves.toBe(allowed);
      await expect(service.can(user, 'project.repo.manage', projectScope)).resolves.toBe(allowed);
      // ADR-0002 §3: standups are configured by the same roles that edit the project.
      await expect(service.can(user, 'project.standup.manage', projectScope)).resolves.toBe(
        allowed,
      );
      if (role !== null) {
        expect(service.canManageStandup(role, projectRole)).toBe(allowed);
      }
    },
  );

  it.each([
    [OWNER, null, false],
    [ADMIN, null, false],
    [MEMBER, 'ADMIN', true],
    [MEMBER, 'MEMBER', true],
    [MEMBER, null, false],
    [null, 'MEMBER', false],
  ] as const)(
    'project.standup.answer for workspace role %s and project role %s: allowed %s',
    async (role, projectRole, allowed) => {
      repository.findWorkspaceRole.mockResolvedValue(role);
      repository.findProjectRole.mockResolvedValue(projectRole);
      const projectScope = { ...scope, projectId: 'project' };
      await expect(service.can(user, 'project.standup.answer', projectScope)).resolves.toBe(
        allowed,
      );
    },
  );

  it.each([
    [OWNER, null, false],
    [ADMIN, null, false],
    [MEMBER, 'ADMIN', true],
    [MEMBER, 'MEMBER', true],
    [MEMBER, null, false],
    [null, 'ADMIN', false],
  ] as const)(
    'project.task.read/write for workspace role %s and project role %s: allowed %s',
    async (role, projectRole, allowed) => {
      repository.findWorkspaceRole.mockResolvedValue(role);
      repository.findProjectRole.mockResolvedValue(projectRole);
      const projectScope = { ...scope, projectId: 'project' };
      await expect(service.can(user, 'project.task.read', projectScope)).resolves.toBe(allowed);
      await expect(service.can(user, 'project.task.write', projectScope)).resolves.toBe(allowed);
    },
  );

  it.each([
    [OWNER, 'ADMIN', true, true, true],
    [OWNER, 'MEMBER', true, true, true],
    [OWNER, null, true, true, false],
    [ADMIN, 'ADMIN', true, true, true],
    [ADMIN, 'MEMBER', true, true, true],
    [ADMIN, null, true, true, false],
    [MEMBER, 'ADMIN', true, true, true],
    [MEMBER, 'MEMBER', true, false, true],
    [MEMBER, null, false, false, false],
    [null, 'ADMIN', false, false, false],
    [null, 'MEMBER', false, false, false],
    [null, null, false, false, false],
  ] as const)(
    'project membership permissions for workspace role %s and project role %s',
    async (role, projectRole, canList, canManage, canLeave) => {
      repository.findWorkspaceRole.mockResolvedValue(role);
      repository.findProjectRole.mockResolvedValue(projectRole);
      const projectScope = { ...scope, projectId: 'project' };
      await expect(service.can(user, 'project.member.list', projectScope)).resolves.toBe(canList);
      for (const permission of [
        'project.member.add',
        'project.member.remove',
        'project.member.role.change',
      ]) {
        await expect(service.can(user, permission, projectScope)).resolves.toBe(canManage);
      }
      await expect(service.can(user, 'project.leave', projectScope)).resolves.toBe(canLeave);
    },
  );

  it.each([
    [OWNER, null, false],
    [ADMIN, null, false],
    [MEMBER, 'ADMIN', true],
    [MEMBER, 'MEMBER', true],
    [MEMBER, null, false],
    [null, 'ADMIN', false],
  ] as const)(
    'project.decision.read/write for workspace role %s and project role %s: allowed %s',
    async (role, projectRole, allowed) => {
      repository.findWorkspaceRole.mockResolvedValue(role);
      repository.findProjectRole.mockResolvedValue(projectRole);
      const projectScope = { ...scope, projectId: 'project' };
      await expect(service.can(user, 'project.decision.read', projectScope)).resolves.toBe(allowed);
      await expect(service.can(user, 'project.decision.write', projectScope)).resolves.toBe(
        allowed,
      );
      await expect(service.can(user, 'project.decision.read', scope)).resolves.toBe(false);
    },
  );

  it('decides project access from facts alone, for the check under the row lock', () => {
    expect(service.canReadProjectFacts(MEMBER, 'MEMBER')).toBe(true);
    expect(service.canReadProjectFacts(MEMBER, null)).toBe(false);
    expect(service.canReadProjectFacts(ADMIN, null)).toBe(true);
    expect(service.canReadProjectFacts(OWNER, null)).toBe(true);
    expect(service.canReadProjectFacts(null, 'ADMIN')).toBe(false);
    expect(repository.findWorkspaceRole).not.toHaveBeenCalled();
  });

  it('decides task access from facts alone, for the check under the row lock', () => {
    expect(service.canReadTaskFacts(MEMBER, 'MEMBER')).toBe(true);
    expect(service.canWriteTaskFacts(MEMBER, 'ADMIN')).toBe(true);
    expect(service.canWriteTaskFacts(ADMIN, null)).toBe(false);
    expect(service.canWriteTaskFacts(null, 'ADMIN')).toBe(false);
    expect(repository.findWorkspaceRole).not.toHaveBeenCalled();
  });

  it('denies project.read without both the workspace and the project', async () => {
    repository.findWorkspaceRole.mockResolvedValue(OWNER);
    await expect(service.can(user, 'project.read', scope)).resolves.toBe(false);
    await expect(service.can(user, 'project.read', { projectId: 'project' })).resolves.toBe(false);
    expect(repository.findWorkspaceRole).not.toHaveBeenCalled();
  });

  it('gives no project role without an active workspace membership (UL-569)', async () => {
    repository.findProjectRole.mockResolvedValue('ADMIN');
    await expect(service.getProjectRole(user, workspaceId, 'project')).resolves.toBeNull();
    expect(repository.findProjectRole).not.toHaveBeenCalled();

    repository.findWorkspaceRole.mockResolvedValue(MEMBER);
    await expect(service.getProjectRole(user, workspaceId, 'project')).resolves.toBe('ADMIN');
    expect(repository.findProjectRole).toHaveBeenCalledWith(user.id, workspaceId, 'project');
  });

  describe('projectCapabilities (UL-569)', () => {
    const projectScope = { ...scope, projectId: 'project' };
    const viaCan = async () => ({
      canEditProject: await service.can(user, 'project.update', projectScope),
      canManageMembers: await service.can(user, 'project.member.add', projectScope),
      canCreateChannel: await service.can(user, 'channel.create', projectScope),
      canLeaveProject: await service.can(user, 'project.leave', projectScope),
      canReadTasks: await service.can(user, 'project.task.read', projectScope),
    });
    const roles = [
      [OWNER, null],
      [OWNER, 'MEMBER'],
      [ADMIN, null],
      [MEMBER, 'ADMIN'],
      [MEMBER, 'MEMBER'],
      [MEMBER, null],
      [null, 'ADMIN'],
    ] as const;

    it.each(roles)(
      'answers as can() does for workspace role %s and project role %s',
      async (role, projectRole) => {
        repository.findWorkspaceRole.mockResolvedValue(role);
        repository.findProjectRole.mockResolvedValue(projectRole);
        const capabilities = await service.projectCapabilities(user, workspaceId, 'project');
        expect(capabilities).toEqual({
          ...(await viaCan()),
          memberRole: role === null ? null : projectRole,
        });
      },
    );

    it.each(roles)(
      'keeps only the reads under impersonation for workspace role %s and project role %s',
      async (role, projectRole) => {
        repository.findWorkspaceRole.mockResolvedValue(role);
        repository.findProjectRole.mockResolvedValue(projectRole);
        const impersonation = { id: 'imp', adminUserId: 'admin', parentSessionId: 'parent' };
        await ActorContext.run(async () => {
          const capabilities = await service.projectCapabilities(user, workspaceId, 'project');
          expect(capabilities).toMatchObject(await viaCan());
          expect(capabilities).toMatchObject({
            canEditProject: false,
            canManageMembers: false,
            canCreateChannel: false,
            canLeaveProject: false,
          });
        }, impersonation);
      },
    );

    it('reads each role once', async () => {
      repository.findWorkspaceRole.mockResolvedValue(MEMBER);
      repository.findProjectRole.mockResolvedValue('MEMBER');
      await service.projectCapabilities(user, workspaceId, 'project');
      expect(repository.findWorkspaceRole).toHaveBeenCalledTimes(1);
      expect(repository.findProjectRole).toHaveBeenCalledTimes(1);
    });
  });

  it('allows active users to create a workspace before joining one', async () => {
    await expect(service.can(user, 'workspace.create')).resolves.toBe(true);
    repository.isActiveUser.mockResolvedValue(false);
    await expect(service.can(user, 'workspace.create')).resolves.toBe(false);
  });

  it.each([
    [true, null, undefined, true, true],
    [true, 'member@example.com', 'Member@example.com', true, true],
    [true, 'member@example.com', 'other@example.com', true, false],
    [true, 'member@example.com', undefined, true, false],
    [false, null, undefined, true, false],
    [true, null, undefined, false, false],
  ] as const)(
    'checks invitation validity, verified email and active user (%#)',
    async (valid, email, verifiedEmail, active, expected) => {
      repository.isActiveUser.mockResolvedValue(active);
      const invitation = { valid, email };
      const context = verifiedEmail === undefined ? { invitation } : { invitation, verifiedEmail };
      await expect(service.can(user, 'workspace.invite.accept', context)).resolves.toBe(expected);
    },
  );

  const channel = { id: 'channel', workspaceId, projectId: 'project' } as const;

  it.each([
    ['PUBLIC', MEMBER, 'MEMBER', null, true],
    ['PUBLIC', ADMIN, null, null, false],
    // A channel_members row grants nothing on a PUBLIC channel (ADR-0002 §4).
    ['PUBLIC', MEMBER, null, 'MEMBER', false],
    // A project_members row left behind does not outlive the workspace membership.
    ['PUBLIC', null, 'MEMBER', null, false],
    ['PRIVATE', MEMBER, 'MEMBER', 'MEMBER', true],
    ['PRIVATE', MEMBER, 'MEMBER', null, false],
    ['PRIVATE', ADMIN, null, 'MEMBER', false],
    ['DM', MEMBER, null, 'MEMBER', true],
    ['DM', MEMBER, null, null, false],
    ['GROUP', MEMBER, null, 'MEMBER', true],
    ['GROUP', null, null, 'MEMBER', false],
  ] as const)(
    'channel.read on %s: ws %s, project %s, channel %s → %s',
    async (type, role, projectRole, channelRole, allowed) => {
      const row = { ...channel, type };
      repository.findChannel.mockResolvedValue({
        ...row,
        name: 'c',
        description: '',
        archivedAt: null,
      });
      repository.findWorkspaceRole.mockResolvedValue(role);
      repository.findProjectRole.mockResolvedValue(projectRole);
      repository.findChannelRole.mockResolvedValue(channelRole);

      await expect(service.can(user, 'channel.read', { channelId: 'channel' })).resolves.toBe(
        allowed,
      );
      // An already-loaded row saves the fetch.
      await expect(service.can(user, 'channel.read', { channel: row })).resolves.toBe(allowed);
    },
  );

  it('denies channel.read for a missing channel and for a DM or GROUP without a project', async () => {
    await expect(service.can(user, 'channel.read', { channelId: 'missing' })).resolves.toBe(false);
    repository.findWorkspaceRole.mockResolvedValue(MEMBER);
    repository.findChannelRole.mockResolvedValue('MEMBER');
    for (const type of ['PUBLIC', 'PRIVATE'] as const) {
      const loose = { ...channel, type, projectId: null };
      await expect(service.can(user, 'channel.read', { channel: loose })).resolves.toBe(false);
    }
  });

  it('reads only the facts channel.read needs and stops at the first denial', async () => {
    const publicRow = { ...channel, type: 'PUBLIC' as const };
    const privateRow = { ...channel, type: 'PRIVATE' as const };

    // Outside the workspace: no further membership query.
    await expect(service.can(user, 'channel.read', { channel: publicRow })).resolves.toBe(false);
    expect(repository.findProjectRole).not.toHaveBeenCalled();
    expect(repository.findChannelRole).not.toHaveBeenCalled();

    // A PUBLIC channel never needs the channel role.
    repository.findWorkspaceRole.mockResolvedValue(MEMBER);
    repository.findProjectRole.mockResolvedValue('MEMBER');
    await expect(service.can(user, 'channel.read', { channel: publicRow })).resolves.toBe(true);
    expect(repository.findChannelRole).not.toHaveBeenCalled();

    // A PRIVATE channel outside the reader's project is denied before the channel role.
    repository.findProjectRole.mockResolvedValue(null);
    await expect(service.can(user, 'channel.read', { channel: privateRow })).resolves.toBe(false);
    expect(repository.findChannelRole).not.toHaveBeenCalled();

    repository.findProjectRole.mockResolvedValue('MEMBER');
    repository.findChannelRole.mockResolvedValue('MEMBER');
    await expect(service.can(user, 'channel.read', { channel: privateRow })).resolves.toBe(true);
    expect(repository.findChannelRole).toHaveBeenCalledOnce();
  });

  it('channel.message.send is channel.read plus an unarchived channel', async () => {
    repository.findWorkspaceRole.mockResolvedValue(MEMBER);
    repository.findProjectRole.mockResolvedValue('MEMBER');
    const row = { ...channel, type: 'PUBLIC' as const, archivedAt: null };

    await expect(service.can(user, 'channel.message.send', { channel: row })).resolves.toBe(true);
    await expect(
      service.can(user, 'channel.message.send', {
        channel: { ...row, archivedAt: new Date('2026-12-01T00:00:00.000Z') },
      }),
    ).resolves.toBe(false);
    // A row without archive facts is unknown, not implicitly sendable.
    await expect(
      service.can(user, 'channel.message.send', { channel: { ...channel, type: 'PUBLIC' } }),
    ).resolves.toBe(false);
  });

  it('channel.message.pin is channel.read plus an unarchived channel, also in a DM whose peer left (UL-248)', async () => {
    repository.findWorkspaceRole.mockResolvedValue(MEMBER);
    repository.findProjectRole.mockResolvedValue('MEMBER');
    const row = { ...channel, type: 'PUBLIC' as const, archivedAt: null };

    await expect(service.can(user, 'channel.message.pin', { channel: row })).resolves.toBe(true);
    await expect(
      service.can(user, 'channel.message.pin', {
        channel: { ...row, archivedAt: new Date('2026-12-01T00:00:00.000Z') },
      }),
    ).resolves.toBe(false);
    await expect(
      service.can(user, 'channel.message.pin', { channel: { ...channel, type: 'PUBLIC' } }),
    ).resolves.toBe(false);

    // Unlike sending, pinning does not look for an active DM peer (the mock has no such lookup:
    // calling it would throw).
    repository.findChannelRole.mockResolvedValue('MEMBER');
    const dm = { ...channel, type: 'DM' as const, projectId: null, archivedAt: null };
    await expect(service.can(user, 'channel.message.pin', { channel: dm })).resolves.toBe(true);

    // Without read access there is nothing to pin.
    repository.findProjectRole.mockResolvedValue(null);
    await expect(service.can(user, 'channel.message.pin', { channel: row })).resolves.toBe(false);
  });

  it('decides message sending from locked facts alone', () => {
    const facts = {
      channel: { ...channel, type: 'PUBLIC' as const, archivedAt: null },
      workspaceRole: MEMBER,
      projectRole: 'MEMBER' as const,
      channelRole: null,
    };

    expect(service.canSendMessageFacts(facts)).toBe(true);
    expect(
      service.canSendMessageFacts({
        ...facts,
        channel: { ...facts.channel, archivedAt: new Date('2026-12-01T00:00:00.000Z') },
      }),
    ).toBe(false);
    expect(service.canSendMessageFacts({ ...facts, projectRole: null })).toBe(false);
    expect(repository.findWorkspaceRole).not.toHaveBeenCalled();
  });

  it('lets the channel managers of §5 moderate messages in channels they can read (UL-478)', () => {
    const facts: MessageSendFacts = {
      channel: { ...channel, type: 'PUBLIC', archivedAt: null },
      workspaceRole: MEMBER,
      projectRole: 'MEMBER',
      channelRole: null,
    };
    const moderate = (overrides: Partial<MessageSendFacts>) =>
      service.canModerateMessageFacts({ ...facts, ...overrides });

    // PUBLIC: workspace OWNER/ADMIN, project ADMIN or channel ADMIN; a plain member does not.
    expect(moderate({})).toBe(false);
    expect(moderate({ workspaceRole: ADMIN })).toBe(true);
    expect(moderate({ workspaceRole: OWNER })).toBe(true);
    expect(moderate({ projectRole: 'ADMIN' })).toBe(true);
    expect(moderate({ channelRole: 'ADMIN' })).toBe(true);
    expect(moderate({ channelRole: 'MEMBER' })).toBe(false);
    // The admin role never widens reading: no project membership, no access.
    expect(moderate({ workspaceRole: OWNER, projectRole: null })).toBe(false);

    // PRIVATE needs direct membership, whatever the admin role.
    const privateChannel = { ...facts.channel, type: 'PRIVATE' as const };
    expect(moderate({ channel: privateChannel, workspaceRole: OWNER })).toBe(false);
    expect(moderate({ channel: privateChannel, workspaceRole: OWNER, channelRole: 'MEMBER' })).toBe(
      true,
    );
    expect(moderate({ channel: privateChannel, channelRole: 'ADMIN' })).toBe(true);
    expect(moderate({ channel: privateChannel, projectRole: 'ADMIN', channelRole: 'MEMBER' })).toBe(
      true,
    );
    expect(moderate({ channel: privateChannel, channelRole: 'MEMBER' })).toBe(false);

    // An archived channel refuses every delete.
    const archived = { ...facts.channel, archivedAt: new Date('2026-12-01T00:00:00.000Z') };
    expect(moderate({ channel: archived, workspaceRole: OWNER })).toBe(false);

    // DM and GROUP: a workspace OWNER/ADMIN taking part; a DM whose peer left refuses sending,
    // not deleting (ADR-0002 §7).
    const departedPeerDm: MessageSendFacts = {
      ...facts,
      channel: { ...facts.channel, type: 'DM', projectId: null },
      workspaceRole: ADMIN,
      projectRole: null,
      channelRole: 'MEMBER',
      directMessagePeerActive: false,
    };
    expect(service.canSendMessageFacts(departedPeerDm)).toBe(false);
    expect(service.canDeleteMessageFacts(departedPeerDm)).toBe(true);
    expect(service.canModerateMessageFacts(departedPeerDm)).toBe(true);
    expect(service.canModerateMessageFacts({ ...departedPeerDm, workspaceRole: MEMBER })).toBe(
      false,
    );
    expect(service.canModerateMessageFacts({ ...departedPeerDm, channelRole: null })).toBe(false);
    const group = {
      ...departedPeerDm,
      channel: { ...departedPeerDm.channel, type: 'GROUP' as const },
    };
    expect(service.canModerateMessageFacts(group)).toBe(true);
    expect(service.canModerateMessageFacts({ ...group, workspaceRole: MEMBER })).toBe(false);
  });

  it.each([
    [MEMBER, 'MEMBER', true],
    [MEMBER, 'ADMIN', true],
    [ADMIN, null, false],
    [OWNER, null, false],
    [MEMBER, null, false],
    [null, 'MEMBER', false],
  ] as const)('channel.create for ws %s and project %s: %s', async (role, projectRole, allowed) => {
    repository.findWorkspaceRole.mockResolvedValue(role);
    repository.findProjectRole.mockResolvedValue(projectRole);
    const createScope = { workspaceId, projectId: 'project' };
    await expect(service.can(user, 'channel.create', createScope)).resolves.toBe(allowed);
  });

  it('denies channel.create without both the workspace and the project', async () => {
    repository.findWorkspaceRole.mockResolvedValue(OWNER);
    await expect(service.can(user, 'channel.create', scope)).resolves.toBe(false);
    await expect(service.can(user, 'channel.create', { projectId: 'project' })).resolves.toBe(
      false,
    );
    expect(repository.findWorkspaceRole).not.toHaveBeenCalled();
  });

  it('assertCanRead returns a readable channel and throws 404 for missing or unreadable', async () => {
    const row = {
      ...channel,
      type: 'PUBLIC' as const,
      name: 'c',
      description: '',
      archivedAt: null,
    };
    repository.findChannel.mockResolvedValue(row);
    repository.findWorkspaceRole.mockResolvedValue(MEMBER);
    repository.findProjectRole.mockResolvedValue('MEMBER');
    await expect(service.assertCanRead(user, 'channel')).resolves.toEqual(row);

    repository.findChannel.mockResolvedValue(null);
    await expect(service.assertCanRead(user, 'channel')).rejects.toBeInstanceOf(NotFoundException);

    repository.findChannel.mockResolvedValue(row);
    repository.findProjectRole.mockResolvedValue(null);
    await expect(service.assertCanRead(user, 'channel')).rejects.toBeInstanceOf(NotFoundException);
  });

  const manageMatrix = [
    // PUBLIC: admin roles or channel admin with project membership.
    ['PUBLIC', OWNER, 'MEMBER', null, true],
    ['PUBLIC', ADMIN, 'MEMBER', null, true],
    ['PUBLIC', MEMBER, 'ADMIN', null, true],
    ['PUBLIC', MEMBER, 'MEMBER', 'ADMIN', true],
    ['PUBLIC', MEMBER, 'MEMBER', null, false],
    ['PUBLIC', OWNER, null, null, false],
    // PRIVATE: admin roles need direct channel membership too.
    ['PRIVATE', OWNER, 'MEMBER', 'MEMBER', true],
    ['PRIVATE', ADMIN, 'MEMBER', 'MEMBER', true],
    ['PRIVATE', MEMBER, 'ADMIN', 'MEMBER', true],
    ['PRIVATE', MEMBER, 'MEMBER', 'ADMIN', true],
    ['PRIVATE', OWNER, 'MEMBER', null, false],
    ['PRIVATE', MEMBER, 'MEMBER', 'MEMBER', false],
    // DM and GROUP are never manageable.
    ['DM', OWNER, null, 'MEMBER', false],
    ['GROUP', OWNER, null, 'MEMBER', false],
  ] as const;

  it.each(manageMatrix)(
    'channel.manage on %s: ws %s, project %s, channel %s → %s',
    async (type, role, projectRole, channelRole, allowed) => {
      const row = { ...channel, type, archivedAt: null };
      repository.findChannel.mockResolvedValue({ ...row, name: 'c', description: '' });
      repository.findWorkspaceRole.mockResolvedValue(role);
      repository.findProjectRole.mockResolvedValue(projectRole);
      repository.findChannelRole.mockResolvedValue(channelRole);

      await expect(service.can(user, 'channel.manage', { channelId: 'channel' })).resolves.toBe(
        allowed,
      );
      await expect(service.can(user, 'channel.manage', { channel: row })).resolves.toBe(allowed);
    },
  );

  it('forbids managing a channel without an active workspace membership', async () => {
    const row = { ...channel, type: 'PUBLIC' as const, archivedAt: null };
    repository.findChannel.mockResolvedValue({ ...row, name: 'c', description: '' });
    repository.findWorkspaceRole.mockResolvedValue(null);
    repository.findProjectRole.mockResolvedValue('ADMIN');
    repository.findChannelRole.mockResolvedValue(null);

    await expect(service.can(user, 'channel.manage', { channel: row })).resolves.toBe(false);
  });

  it('forbids managing an archived channel regardless of role', async () => {
    const row = {
      ...channel,
      type: 'PUBLIC' as const,
      archivedAt: new Date('2026-11-30T12:00:00.000Z'),
    };
    repository.findChannel.mockResolvedValue({ ...row, name: 'c', description: '' });
    repository.findWorkspaceRole.mockResolvedValue(OWNER);
    repository.findProjectRole.mockResolvedValue('MEMBER');
    repository.findChannelRole.mockResolvedValue(null);

    await expect(service.can(user, 'channel.manage', { channel: row })).resolves.toBe(false);
  });

  it('lists readable channel ids only inside a workspace the user belongs to', async () => {
    await expect(service.listReadableChannelIds(user, workspaceId)).resolves.toEqual([]);
    expect(repository.listReadableChannelIds).not.toHaveBeenCalled();

    repository.findWorkspaceRole.mockResolvedValue(MEMBER);
    repository.listReadableChannelIds.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
    await expect(service.listReadableChannelIds(user, workspaceId, 'project')).resolves.toEqual([
      'a',
      'b',
    ]);
    expect(repository.listReadableChannelIds).toHaveBeenCalledWith(
      user.id,
      workspaceId,
      'project',
      false,
    );
  });

  it('lists projects with readable content only inside a workspace the user belongs to', async () => {
    repository.listMemberProjectIds.mockResolvedValue([{ projectId: 'a' }, { projectId: 'b' }]);
    await expect(service.listContentReadableProjectIds(user, workspaceId)).resolves.toEqual([]);
    expect(repository.listMemberProjectIds).not.toHaveBeenCalled();

    repository.findWorkspaceRole.mockResolvedValue(MEMBER);
    await expect(
      service.listContentReadableProjectIds(user, workspaceId, 'project'),
    ).resolves.toEqual(['a', 'b']);
    expect(repository.listMemberProjectIds).toHaveBeenCalledWith(user.id, workspaceId, 'project');
  });

  it('gives a workspace admin no project content without a project membership', async () => {
    repository.findWorkspaceRole.mockResolvedValue(ADMIN);
    await expect(service.listContentReadableProjectIds(user, workspaceId)).resolves.toEqual([]);
  });

  // The same table runs against the SQL in test/integration/repo-visibility.int-spec.ts.
  describe('canSeeRepo (UL-315, ADR-0011)', () => {
    const channel = (type: ChannelAccess['type'], projectId: string | null = 'project') => ({
      id: 'channel',
      type,
      workspaceId,
      projectId,
    });
    type Facts = NonNullable<Awaited<ReturnType<AccessRepository['findRepoFacts']>>>;
    let roles: Omit<Facts, 'repo'>;
    const connect = (visibility: 'PROJECT' | 'CHANNEL', notifyChannel: ChannelAccess | null) =>
      repository.findRepoFacts.mockResolvedValue({
        repo: { projectId: 'project', visibility, notifyChannel },
        ...roles,
      });
    const see = () => service.canSeeRepo(user, 'connection');

    /** Roles in the workspace, the project and the channel; then PROJECT, CHANNEL private, public. */
    const people = [
      ['workspace owner outside the project', OWNER, null, null, false, false, false],
      ['workspace admin outside the project', ADMIN, null, null, false, false, false],
      ['workspace owner in the project', OWNER, 'MEMBER', null, true, false, true],
      ['workspace admin in the project and channel', ADMIN, 'MEMBER', 'MEMBER', true, true, true],
      ['project admin outside the channel', MEMBER, 'ADMIN', null, true, false, true],
      ['project member in the channel', MEMBER, 'MEMBER', 'MEMBER', true, true, true],
      ['project member outside the channel', MEMBER, 'MEMBER', null, true, false, true],
      ['workspace member outside the project', MEMBER, null, null, false, false, false],
      ['removed from the project, channel row left', MEMBER, null, 'ADMIN', false, false, false],
      // The query answers no role at all for a deactivated account (P-2).
      ['removed from the workspace, rows left', null, 'ADMIN', 'ADMIN', false, false, false],
    ] as const;

    it.each(people)('%s', async (_who, workspaceRole, projectRole, channelRole, ...expected) => {
      roles = { workspaceRole, projectRole, channelRole };
      const [whole, closed, open] = expected;
      for (const notifyChannel of [channel('PRIVATE'), channel('PUBLIC'), null]) {
        connect('PROJECT', notifyChannel);
        await expect(see()).resolves.toBe(whole);
      }
      connect('CHANNEL', channel('PRIVATE'));
      await expect(see()).resolves.toBe(closed);
      connect('CHANNEL', channel('PUBLIC'));
      await expect(see()).resolves.toBe(open);
      // Without its channel, or with one that is not the project's own, CHANNEL admits nobody.
      for (const other of [null, channel('PUBLIC', 'other'), channel('GROUP', null)]) {
        connect('CHANNEL', other);
        await expect(see()).resolves.toBe(false);
      }
    });

    it('is closed to a support session, whoever it acts as', async () => {
      const impersonation = { id: 'imp', adminUserId: 'admin', parentSessionId: 'parent' };
      roles = { workspaceRole: OWNER, projectRole: 'ADMIN', channelRole: 'ADMIN' };
      for (const visibility of ['PROJECT', 'CHANNEL'] as const) {
        connect(visibility, channel('PUBLIC'));
        await expect(see()).resolves.toBe(true);
        await expect(ActorContext.run(see, impersonation)).resolves.toBe(false);
      }
    });

    it('asks one query, every time: connection and roles are of one moment', async () => {
      roles = { workspaceRole: MEMBER, projectRole: 'MEMBER', channelRole: 'MEMBER' };
      connect('CHANNEL', channel('PRIVATE'));
      await expect(see()).resolves.toBe(true);
      roles = { ...roles, channelRole: null };
      connect('CHANNEL', channel('PRIVATE'));
      await expect(see()).resolves.toBe(false);
      expect(repository.findRepoFacts.mock.calls).toEqual([
        [user.id, 'connection', undefined],
        [user.id, 'connection', undefined],
      ]);
      // A role read apart from the connection could belong to a channel it has already left.
      expect(repository.findWorkspaceRole).not.toHaveBeenCalled();
      expect(repository.findProjectRole).not.toHaveBeenCalled();
      expect(repository.findChannelRole).not.toHaveBeenCalled();
    });

    it('is `project.repo.read`, and false without a connection', async () => {
      await expect(see()).resolves.toBe(false);
      roles = { workspaceRole: MEMBER, projectRole: 'MEMBER', channelRole: null };
      connect('PROJECT', null);
      const projectRepoId = 'connection';
      await expect(service.can(user, 'project.repo.read', { projectRepoId })).resolves.toBe(true);
      const project = { workspaceId, projectId: 'project' };
      await expect(service.can(user, 'project.repo.read', project)).resolves.toBe(false);
    });

    it('lists the people the query finds, inside the given transaction', async () => {
      const tx = {} as NonNullable<Parameters<AccessRepository['listRepoViewerIds']>[1]>;
      repository.listRepoViewerIds.mockResolvedValue([{ id: 'ann' }]);
      await expect(service.listRepoViewerIds('connection', tx)).resolves.toEqual(['ann']);
      expect(repository.listRepoViewerIds).toHaveBeenCalledWith('connection', tx);
    });
  });

  describe('an impersonation session (UL-550, ADR-0007 §7.4, §7.7)', () => {
    const impersonation = { id: 'imp', adminUserId: 'admin', parentSessionId: 'parent' };
    const channel = { id: 'channel', workspaceId, projectId: 'project' } as const;
    const asSupport = <T>(work: () => Promise<T>) => ActorContext.run(work, impersonation);

    it('reads a PUBLIC channel as the user does, never PRIVATE, DM or GROUP', async () => {
      repository.findWorkspaceRole.mockResolvedValue(OWNER);
      repository.findProjectRole.mockResolvedValue('MEMBER');
      repository.findChannelRole.mockResolvedValue('ADMIN');
      await asSupport(async () => {
        await expect(
          service.can(user, 'channel.read', { channel: { ...channel, type: 'PUBLIC' } }),
        ).resolves.toBe(true);
        for (const type of ['PRIVATE', 'DM', 'GROUP'] as const) {
          await expect(
            service.can(user, 'channel.read', { channel: { ...channel, type } }),
          ).resolves.toBe(false);
        }
      });
      // Outside the impersonation the same OWNER reads the PRIVATE channel.
      await expect(
        service.can(user, 'channel.read', { channel: { ...channel, type: 'PRIVATE' } }),
      ).resolves.toBe(true);
    });

    // The list behind the batch file links (UL-894): the query itself keeps PUBLIC channels only.
    it('asks for PUBLIC channels only across all workspaces, and for all of them outside it', async () => {
      await asSupport(() => service.listAllReadableChannelIds(user));
      expect(repository.listAllReadableChannelIds).toHaveBeenLastCalledWith(user.id, true);
      await service.listAllReadableChannelIds(user);
      expect(repository.listAllReadableChannelIds).toHaveBeenLastCalledWith(user.id, false);
    });

    it('answers 404 for a PRIVATE channel', async () => {
      repository.findWorkspaceRole.mockResolvedValue(OWNER);
      repository.findChannel.mockResolvedValue({
        ...channel,
        type: 'PRIVATE',
        name: 'ops',
        description: '',
        archivedAt: null,
      });
      await asSupport(async () => {
        await expect(service.assertCanRead(user, 'channel')).rejects.toBeInstanceOf(
          NotFoundException,
        );
      });
    });

    it('inherits no right beyond reading, a workspace OWNER included', async () => {
      repository.findWorkspaceRole.mockResolvedValue(OWNER);
      await asSupport(async () => {
        for (const permission of [
          'workspace.update',
          'workspace.invite.create',
          'workspace.member.remove',
          'project.create',
          'workspace.create',
        ] as Permission[]) {
          await expect(service.can(user, permission, scope)).resolves.toBe(false);
        }
        await expect(service.can(user, 'workspace.read', scope)).resolves.toBe(true);
      });
    });

    it('lists PUBLIC channels only', async () => {
      repository.findWorkspaceRole.mockResolvedValue(MEMBER);
      await asSupport(() => service.listReadableChannelIds(user, workspaceId));
      expect(repository.listReadableChannelIds).toHaveBeenCalledWith(
        user.id,
        workspaceId,
        undefined,
        true,
      );
    });
  });
});
