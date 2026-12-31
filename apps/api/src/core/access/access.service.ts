import { Injectable } from '@nestjs/common';
import type {
  ChannelRole,
  ChannelType,
  ProjectRole,
  RepoVisibility,
  WsRole,
} from '../../generated/prisma/enums.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AccessRepository } from './access.repository.js';
import {
  type PlatformAccess,
  type PlatformPermission,
  platformRoles,
} from './platform-permissions.js';
import { apiError } from '../errors/api-error.js';
import { ActorContext } from './actor-context.js';

/** The permissions an impersonation session keeps (ADR-0007 §7.3, §7.7): reading only. */
const IMPERSONATION_READS: ReadonlySet<string> = new Set([
  'workspace.read',
  'workspace.member.list',
  'project.read',
  'project.member.list',
  'project.task.read',
  'channel.read',
]);

/**
 * `sessionId`: the session of the request, whose Admin Mode counts. `adminMode: 'optional'` skips
 * that check, only for the routes that open, show and close the mode itself.
 */
export interface PlatformAccessOptions {
  sessionId?: string;
  adminMode?: 'required' | 'optional';
}

const OWNER = 'OWNER' satisfies WsRole;
const ADMIN = 'ADMIN' satisfies WsRole;
const MEMBER = 'MEMBER' satisfies WsRole;

const workspaceRoles = {
  'workspace.read': [OWNER, ADMIN, MEMBER],
  'workspace.update': [OWNER, ADMIN],
  'workspace.member.list': [OWNER, ADMIN, MEMBER],
  'workspace.member.remove': [OWNER, ADMIN],
  'workspace.member.role.change': [OWNER],
  'workspace.ownership.transfer': [OWNER],
  'workspace.leave': [ADMIN, MEMBER],
  'workspace.invite.create': [OWNER, ADMIN],
  'workspace.invite.list': [OWNER, ADMIN],
  'workspace.invite.revoke': [OWNER, ADMIN],
  'project.create': [OWNER, ADMIN],
} satisfies Record<string, readonly WsRole[]>;

type WorkspacePermission = keyof typeof workspaceRoles;

export type Permission =
  | WorkspacePermission
  | 'workspace.create'
  | 'workspace.invite.accept'
  | 'project.read'
  | 'project.update'
  | 'project.member.list'
  | 'project.member.add'
  | 'project.member.remove'
  | 'project.member.role.change'
  | 'project.leave'
  | 'project.repo.manage'
  | 'project.repo.read'
  | 'project.standup.manage'
  | 'project.standup.answer'
  | 'project.task.read'
  | 'project.task.write'
  | 'project.decision.read'
  | 'project.decision.write'
  | 'channel.read'
  | 'channel.message.send'
  | 'channel.message.pin'
  | 'channel.create'
  | 'channel.manage';

/** What `channel.read` and `assertCanRead` decide on: the channel row's access-relevant fields. */
export interface ChannelAccess {
  id: string;
  type: ChannelType;
  workspaceId: string;
  projectId: string | null;
  /** Optional because plain read access ignores it; send and manage access treat a missing value as unknown. */
  archivedAt?: Date | null;
}

/** Channel ACL inputs after their membership rows have been read under transaction row locks. */
export interface ChannelAccessFacts {
  channel: ChannelAccess;
  workspaceRole: WsRole | null;
  projectRole: ProjectRole | null;
  channelRole: ChannelRole | null;
}

/** What `canSeeRepoFacts` decides on: the connected repository and the person's three roles. */
export interface RepoAccessFacts extends Omit<ChannelAccessFacts, 'channel'> {
  repo: { projectId: string; visibility: RepoVisibility; notifyChannel: ChannelAccess | null };
}

export type MessageSendFacts = Omit<ChannelAccessFacts, 'channel'> & {
  channel: ChannelAccess & { archivedAt: Date | null };
  directMessagePeerActive?: boolean;
};

export interface AccessScope {
  workspaceId?: string;
  projectId?: string;
  channelId?: string;
  /** An already-loaded channel: `can` skips its own fetch when the caller has the row. */
  channel?: ChannelAccess;
  /** The connection (`project_repos.id`), for `project.repo.read` only. */
  projectRepoId?: string;
  targetRole?: WsRole;
  newRole?: WsRole;
  targetUserId?: string;
  invitation?: { valid: boolean; email: string | null };
  verifiedEmail?: string;
}

function isWorkspacePermission(permission: string): permission is WorkspacePermission {
  return Object.hasOwn(workspaceRoles, permission);
}

/** An owner invites admins and members; an admin invites members only (ADR-0002 §2). */
function invitationRoleAllowed(role: WsRole, targetRole: WsRole | undefined): boolean {
  return targetRole === MEMBER || (role === OWNER && targetRole === ADMIN);
}

/** What decides a platform route: the account and Admin Mode of the session that asks. */
export interface PlatformAccount {
  platformRole: string | null;
  totpEnabledAt: Date | null;
  adminModeUntil: Date | null;
}

/** The rule itself, for facts read by the guard or again under a lock (UL-565). */
export function platformVerdict(
  permission: PlatformPermission,
  account: PlatformAccount | null,
  adminMode: 'required' | 'optional' = 'required',
): PlatformAccess {
  const allowed: readonly string[] = platformRoles[permission];
  if (!account?.platformRole || !allowed.includes(account.platformRole)) return 'hidden';
  if (account.totpEnabledAt === null) return 'two_factor_required';
  if (adminMode === 'optional') return 'granted';
  // Admin Mode (ADR-0007 §4): only the session that re-entered its code, and only until then.
  const until = account.adminModeUntil;
  return until !== null && until.getTime() > Date.now() ? 'granted' : 'admin_mode_required';
}

@Injectable()
export class AccessService {
  constructor(private readonly repository: AccessRepository) {}

  getWorkspaceRole(user: { id: string }, workspaceId: string): Promise<WsRole | null> {
    return this.repository.findWorkspaceRole(user.id, workspaceId);
  }

  /**
   * The platform level of ADR-0007 §2. Deny by default (P-1): an unknown permission, a missing or
   * deactivated account and an account without a platform role are all `hidden`. The role is read
   * from the database, not from the token, so revoking it takes effect on the next request.
   */
  async platformAccess(
    user: { id: string },
    permission: string,
    { sessionId, adminMode = 'required' }: PlatformAccessOptions = {},
  ): Promise<PlatformAccess> {
    if (!Object.hasOwn(platformRoles, permission)) return 'hidden';
    const account = await this.repository.findPlatformAccount(user.id, sessionId);
    return platformVerdict(permission as PlatformPermission, account, adminMode);
  }

  /**
   * The caller's project role, or `null` without an active workspace membership: a
   * `project_members` row left behind does not outlive the workspace membership (ADR-0002 §1).
   */
  async getProjectRole(
    user: { id: string },
    workspaceId: string,
    projectId: string,
  ): Promise<ProjectRole | null> {
    if ((await this.getWorkspaceRole(user, workspaceId)) === null) return null;
    return this.repository.findProjectRole(user.id, workspaceId, projectId);
  }

  /**
   * What the project page shows the caller (UL-569), from the two roles read once: the same
   * answers as `can` gives for `project.update`, `channel.create`, `project.member.add`,
   * `project.task.read` and `project.leave`, including the read-only impersonation rule.
   */
  async projectCapabilities(user: { id: string }, workspaceId: string, projectId: string) {
    const workspaceRole = await this.getWorkspaceRole(user, workspaceId);
    const memberRole =
      workspaceRole === null
        ? null
        : await this.repository.findProjectRole(user.id, workspaceId, projectId);
    const writable = !ActorContext.isImpersonating();
    const isMember = workspaceRole !== null && memberRole !== null;
    const canManage = workspaceRole !== null && this.canUpdateProject(workspaceRole, memberRole);
    return {
      memberRole,
      canEditProject: writable && canManage,
      canManageMembers: writable && canManage,
      canCreateChannel: writable && isMember,
      canLeaveProject: writable && isMember,
      canReadTasks: this.canReadTaskFacts(workspaceRole, memberRole),
    };
  }

  async projectReadScope(
    user: { id: string },
    workspaceId: string,
  ): Promise<'all' | 'member' | null> {
    return this.projectReadScopeOf(await this.getWorkspaceRole(user, workspaceId));
  }

  /** `projectReadScope` for a role already read under transaction row locks. */
  projectReadScopeOf(role: WsRole | null): 'all' | 'member' | null {
    if (role === OWNER || role === ADMIN) return 'all';
    return role === MEMBER ? 'member' : null;
  }

  async can(user: { id: string }, permission: string, scope: AccessScope = {}): Promise<boolean> {
    // ADR-0007 §7.7: an impersonation session inherits no right beyond reading, whatever the
    // user's role (a WS OWNER's admin actions included), so no GET can expose one either.
    if (ActorContext.isImpersonating() && !IMPERSONATION_READS.has(permission)) return false;
    switch (permission) {
      case 'project.read':
      case 'project.member.list':
      case 'project.update':
      case 'project.repo.manage':
      case 'project.standup.manage':
      case 'project.member.add':
      case 'project.member.remove':
      case 'project.member.role.change': {
        const { workspaceId, projectId } = scope;
        if (!workspaceId || !projectId) return false;
        const role = await this.getWorkspaceRole(user, workspaceId);
        if (!role) return false;
        if (role === OWNER || role === ADMIN) return true;
        const projectRole = await this.repository.findProjectRole(user.id, workspaceId, projectId);
        if (permission === 'project.read' || permission === 'project.member.list') {
          return projectRole !== null;
        }
        return permission === 'project.standup.manage'
          ? this.canManageStandup(role, projectRole)
          : this.canUpdateProject(role, projectRole);
      }
      // Leaving and answering the standup take membership itself: a workspace admin outside the
      // project manages it but has nothing to leave and no standup of their own (UL-373).
      case 'project.leave':
      case 'project.standup.answer': {
        const { workspaceId, projectId } = scope;
        return !!workspaceId && !!projectId && this.isProjectMember(user, workspaceId, projectId);
      }
      case 'project.repo.read':
        return scope.projectRepoId !== undefined && this.canSeeRepo(user, scope.projectRepoId);
    }

    if (permission === 'workspace.create') {
      return this.repository.isActiveUser(user.id);
    }

    if (permission === 'workspace.invite.accept') {
      const { invitation, verifiedEmail } = scope;
      return (
        invitation?.valid === true &&
        (invitation.email === null ||
          invitation.email.toLowerCase() === verifiedEmail?.toLowerCase()) &&
        (await this.repository.isActiveUser(user.id))
      );
    }

    if (permission === 'project.task.read' || permission === 'project.task.write') {
      const { workspaceId, projectId } = scope;
      if (!workspaceId || !projectId) return false;
      const workspaceRole = await this.getWorkspaceRole(user, workspaceId);
      const projectRole =
        workspaceRole === null
          ? null
          : await this.repository.findProjectRole(user.id, workspaceId, projectId);
      return permission === 'project.task.write'
        ? this.canWriteTaskFacts(workspaceRole, projectRole)
        : this.canReadTaskFacts(workspaceRole, projectRole);
    }

    if (permission === 'project.decision.read' || permission === 'project.decision.write') {
      const { workspaceId, projectId } = scope;
      if (!workspaceId || !projectId) return false;
      const workspaceRole = await this.getWorkspaceRole(user, workspaceId);
      const projectRole =
        workspaceRole === null
          ? null
          : await this.repository.findProjectRole(user.id, workspaceId, projectId);
      return permission === 'project.decision.write'
        ? this.canWriteDecisionFacts(workspaceRole, projectRole)
        : this.canReadDecisionFacts(workspaceRole, projectRole);
    }

    if (permission === 'channel.read') {
      const channel =
        scope.channel ??
        (scope.channelId === undefined ? null : await this.repository.findChannel(scope.channelId));
      return channel !== null && (await this.canReadChannel(user, channel));
    }

    if (permission === 'channel.message.send') {
      const channel =
        scope.channel ??
        (scope.channelId === undefined ? null : await this.repository.findChannel(scope.channelId));
      return (
        channel !== null &&
        channel.archivedAt === null &&
        (await this.canReadChannel(user, channel)) &&
        (channel.type !== 'DM' ||
          (await this.repository.hasActiveDirectMessagePeer(
            user.id,
            channel.id,
            channel.workspaceId,
          )))
      );
    }

    if (permission === 'channel.message.pin') {
      // Pinning and unpinning (ADR-0002 §7, UL-248): anyone who can read an active channel. Unlike
      // sending, a `DM` whose peer left still allows it.
      const channel =
        scope.channel ??
        (scope.channelId === undefined ? null : await this.repository.findChannel(scope.channelId));
      return (
        channel !== null &&
        channel.archivedAt === null &&
        (await this.canReadChannel(user, channel))
      );
    }

    if (permission === 'channel.create') {
      const { workspaceId, projectId } = scope;
      // Only a public or private channel of a project can be created through the API (UL-178);
      // its creator must belong to the project (ADR-0002 §5).
      if (!workspaceId || !projectId) return false;
      return this.isProjectMember(user, workspaceId, projectId);
    }

    if (permission === 'channel.manage') {
      const channel =
        scope.channel ??
        (scope.channelId === undefined ? null : await this.repository.findChannel(scope.channelId));
      // Active channels expose archivedAt; snapshots without the field are treated as archived/unknown.
      if (channel?.archivedAt !== null) return false;
      const { workspaceRole, projectRole, channelRole } = await this.readChannelAccessFacts(
        user,
        channel,
      );
      if (!this.canReadChannelFacts({ channel, workspaceRole, projectRole, channelRole })) {
        return false;
      }
      return this.canManageChannel(
        workspaceRole,
        projectRole,
        channelRole,
        channel.type,
        channel.archivedAt,
      );
    }

    const { workspaceId, targetRole, targetUserId, newRole } = scope;
    if (!isWorkspacePermission(permission) || !workspaceId) return false;

    const role = await this.getWorkspaceRole(user, workspaceId);
    const allowedRoles: readonly WsRole[] = workspaceRoles[permission];
    if (!role || !allowedRoles.includes(role)) return false;

    switch (permission) {
      case 'workspace.member.remove':
        return this.canRemoveWorkspaceMember(role, targetRole);
      case 'workspace.member.role.change':
        return this.canChangeWorkspaceMemberRole(role, targetRole, newRole);
      case 'workspace.ownership.transfer': {
        if (!targetUserId || targetUserId === user.id) return false;
        const target = await this.getWorkspaceRole({ id: targetUserId }, workspaceId);
        return target === ADMIN || target === MEMBER;
      }
      case 'workspace.invite.create':
      case 'workspace.invite.list':
      case 'workspace.invite.revoke':
        return invitationRoleAllowed(role, targetRole);
      default:
        return true;
    }
  }

  /** The `project.update` and `project.repo.manage` rows of ADR-0002 §3 for roles already read under a row lock. */
  canUpdateProject(workspaceRole: WsRole, projectRole: ProjectRole | null): boolean {
    return workspaceRole === OWNER || workspaceRole === ADMIN || projectRole === ADMIN;
  }

  /** The `project.standup.manage` row of ADR-0002 §3 for roles already read under a row lock. */
  canManageStandup(workspaceRole: WsRole, projectRole: ProjectRole | null): boolean {
    return workspaceRole === OWNER || workspaceRole === ADMIN || projectRole === ADMIN;
  }

  /**
   * The channel management row of ADR-0002 §5 for roles already read under transaction row locks.
   * `DM` and `GROUP` are never manageable through the API; archived channels are read-only.
   * Active workspace membership is mandatory.
   */
  canManageChannel(
    workspaceRole: WsRole | null,
    projectRole: ProjectRole | null,
    channelRole: ChannelRole | null,
    channelType: ChannelType,
    archivedAt: Date | null,
  ): boolean {
    if (archivedAt !== null) return false;
    if (channelType === 'DM' || channelType === 'GROUP') return false;
    // Active workspace membership is mandatory for every channel management path (ADR-0002 §1).
    if (workspaceRole === null) return false;
    if (
      workspaceRole === OWNER ||
      workspaceRole === ADMIN ||
      projectRole === ADMIN ||
      channelRole === ADMIN
    ) {
      // `PUBLIC` needs project membership; `PRIVATE` also needs direct channel membership.
      if (projectRole === null) return false;
      return channelType === 'PUBLIC' || channelRole !== null;
    }
    return false;
  }

  /**
   * The `project.read` row of the matrix for roles already read under row locks: a workspace OWNER
   * or ADMIN sees every project, a MEMBER only their own.
   */
  canReadProjectFacts(workspaceRole: WsRole | null, projectRole: ProjectRole | null): boolean {
    if (workspaceRole === null) return false;
    return workspaceRole === OWNER || workspaceRole === ADMIN || projectRole !== null;
  }

  /** Task visibility in this slice is project membership plus active workspace membership. */
  canReadTaskFacts(workspaceRole: WsRole | null, projectRole: ProjectRole | null): boolean {
    return workspaceRole !== null && projectRole !== null;
  }

  /** Creation follows the same project-membership row as reading; writer roles arrive later. */
  canWriteTaskFacts(workspaceRole: WsRole | null, projectRole: ProjectRole | null): boolean {
    return this.canReadTaskFacts(workspaceRole, projectRole);
  }

  /**
   * Decisions are project content, like tasks (UL-377): project membership plus active workspace
   * membership. Workspace administrators without a project membership manage the project but do
   * not read what its team decided.
   */
  canReadDecisionFacts(workspaceRole: WsRole | null, projectRole: ProjectRole | null): boolean {
    return workspaceRole !== null && projectRole !== null;
  }

  /** Any project member may save a decision; the source message adds its own read check. */
  canWriteDecisionFacts(workspaceRole: WsRole | null, projectRole: ProjectRole | null): boolean {
    return this.canReadDecisionFacts(workspaceRole, projectRole);
  }

  /** The `project.create` row of the matrix for a role already read under a row lock. */
  canCreateProject(role: WsRole | null): boolean {
    return role !== null && workspaceRoles['project.create'].some((allowed) => allowed === role);
  }

  /** The `workspace.update` row of the matrix for a role already read under a row lock. */
  canUpdateWorkspace(role: WsRole | null): boolean {
    return role !== null && workspaceRoles['workspace.update'].some((allowed) => allowed === role);
  }

  /** The `workspace.member.role.change` row of the matrix for a role read under a row lock. */
  canChangeWorkspaceMemberRole(
    actorRole: WsRole | null,
    targetRole: WsRole | undefined,
    newRole: WsRole | undefined,
  ): boolean {
    return (
      actorRole !== null &&
      workspaceRoles['workspace.member.role.change'].some((role) => role === actorRole) &&
      ((targetRole === ADMIN && newRole === MEMBER) || (targetRole === MEMBER && newRole === ADMIN))
    );
  }

  /** The `workspace.invite.revoke` row of the matrix for a role already read under a row lock. */
  canRevokeInvite(role: WsRole | null, targetRole: WsRole | undefined): boolean {
    return (
      role !== null &&
      workspaceRoles['workspace.invite.revoke'].some((allowed) => allowed === role) &&
      invitationRoleAllowed(role, targetRole)
    );
  }

  /** The `workspace.invite.create` row of the matrix for a role already read under a row lock. */
  canCreateInvite(role: WsRole | null, targetRole: WsRole | undefined): boolean {
    return (
      role !== null &&
      workspaceRoles['workspace.invite.create'].some((allowed) => allowed === role) &&
      invitationRoleAllowed(role, targetRole)
    );
  }

  canRemoveWorkspaceMember(actorRole: WsRole | null, targetRole: WsRole | undefined): boolean {
    return (
      actorRole !== null &&
      workspaceRoles['workspace.member.remove'].some((role) => role === actorRole) &&
      (targetRole === MEMBER || (actorRole === OWNER && targetRole === ADMIN))
    );
  }

  /** The `channel.read` row of ADR-0002 §4 for facts already read under transaction row locks. */
  canReadChannelFacts({
    channel,
    workspaceRole,
    projectRole,
    channelRole,
  }: ChannelAccessFacts): boolean {
    if (workspaceRole === null) return false;
    // ADR-0007 §7.4: an impersonation session never reads PRIVATE, DM or GROUP.
    if (channel.type !== 'PUBLIC' && ActorContext.isImpersonating()) return false;
    if (channel.type === 'PUBLIC') {
      return channel.projectId !== null && projectRole !== null;
    }
    if (channel.type === 'PRIVATE') {
      return channel.projectId !== null && projectRole !== null && channelRole !== null;
    }
    return channelRole !== null;
  }

  /**
   * Who sees the data of a project's connected repository (`project.repo.read`, ADR-0011), for
   * facts already read: a member of its project who, under `CHANNEL`, also reads the notification
   * channel. Without that channel `CHANNEL` admits nobody; an archived one keeps its readers. A
   * support session never sees it, whoever it acts as.
   */
  canSeeRepoFacts({ repo, ...roles }: RepoAccessFacts): boolean {
    if (ActorContext.isImpersonating()) return false;
    if (roles.workspaceRole === null || roles.projectRole === null) return false;
    // No default: a new value does not compile until it is decided here (and in listRepoViewerIds).
    switch (repo.visibility) {
      case 'PROJECT':
        return true;
      case 'CHANNEL': {
        const channel = repo.notifyChannel;
        return (
          channel?.projectId === repo.projectId && this.canReadChannelFacts({ channel, ...roles })
        );
      }
    }
  }

  /**
   * The one question to ask before showing anything of a connected repository: its name, pull
   * requests, checks, or that it is connected (ADR-0011). Never keep the answer: rights change
   * between two requests. `projectRepoId` is `project_repos.id`, not GitHub's id. Pass the
   * transaction's client to decide inside it.
   */
  async canSeeRepo(
    user: { id: string },
    projectRepoId: string,
    client?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const facts = await this.repository.findRepoFacts(user.id, projectRepoId, client);
    return facts !== null && this.canSeeRepoFacts(facts);
  }

  /**
   * Everyone for whom `canSeeRepo` is true right now, by the same rule. People, not sessions: their
   * `user:{id}` rooms hold no support session (ADR-0007 §7.5), and whoever looks up the sessions of
   * these people must leave those out. Pass the transaction's client to decide inside it.
   */
  async listRepoViewerIds(
    projectRepoId: string,
    client?: Prisma.TransactionClient,
  ): Promise<string[]> {
    const rows = await this.repository.listRepoViewerIds(projectRepoId, client);
    return rows.map(({ id }) => id);
  }

  /** Sending requires an unarchived channel and, in a DM, an active peer. */
  canSendMessageFacts(facts: MessageSendFacts): boolean {
    return (
      facts.channel.archivedAt === null &&
      this.canReadChannelFacts(facts) &&
      (facts.channel.type !== 'DM' || facts.directMessagePeerActive === true)
    );
  }

  /**
   * Deleting a message (ADR-0002 §7): the channel is readable and not archived. Unlike sending, a
   * `DM` whose peer left the workspace or was deactivated still allows it.
   */
  canDeleteMessageFacts(facts: MessageSendFacts): boolean {
    return facts.channel.archivedAt === null && this.canReadChannelFacts(facts);
  }

  /**
   * Deleting someone else's message (UL-478, ADR-0002 §7), where a delete is allowed at all
   * (`canDeleteMessageFacts`): in `PUBLIC` and `PRIVATE`, whoever may manage the channel by §5
   * (channel admin, project admin, workspace `OWNER`/`ADMIN`); in `DM` and `GROUP`, which have no
   * channel or project admins, a workspace `OWNER`/`ADMIN` taking part in the conversation. Admin
   * rights never widen reading: without channel access it is `404`. For a `PUBLIC` channel the
   * facts must carry the caller's channel role.
   */
  canModerateMessageFacts(facts: MessageSendFacts): boolean {
    if (!this.canDeleteMessageFacts(facts)) return false;
    const { channel, workspaceRole, projectRole, channelRole } = facts;
    if (channel.type === 'DM' || channel.type === 'GROUP') {
      return workspaceRole === OWNER || workspaceRole === ADMIN;
    }
    return this.canManageChannel(
      workspaceRole,
      projectRole,
      channelRole,
      channel.type,
      channel.archivedAt,
    );
  }

  /**
   * Reads every membership fact a channel management decision needs: management of a `PUBLIC`
   * channel also looks at the channel role (a channel `ADMIN` may manage it), unlike reading.
   */
  private async readChannelAccessFacts(
    user: { id: string },
    channel: ChannelAccess,
  ): Promise<Omit<ChannelAccessFacts, 'channel'>> {
    const workspaceRole = await this.getWorkspaceRole(user, channel.workspaceId);
    const projectRole =
      channel.projectId === null
        ? null
        : await this.repository.findProjectRole(user.id, channel.workspaceId, channel.projectId);
    const channelRole = await this.repository.findChannelRole(user.id, channel.id);
    return { workspaceRole, projectRole, channelRole };
  }

  /**
   * The one place where channel visibility is decided (UL-178): a `PUBLIC` channel to members of
   * its project, a `PRIVATE` one to channel members who are also project members, a `DM` or
   * `GROUP` to its channel members — every variant requires an active workspace membership
   * (ADR-0002 §4). A `channel_members` row alone grants nothing on a `PUBLIC` channel.
   *
   * The decision itself is `canReadChannelFacts`; this method only reads the facts it needs, in
   * order, and stops at the first one that already denies: no project role is read without a
   * workspace membership, and no channel role for a `PUBLIC` channel (it plays no part there).
   */
  private async canReadChannel(user: { id: string }, channel: ChannelAccess): Promise<boolean> {
    const workspaceRole = await this.getWorkspaceRole(user, channel.workspaceId);
    if (workspaceRole === null) return false;
    const projectRole =
      channel.projectId !== null && (channel.type === 'PUBLIC' || channel.type === 'PRIVATE')
        ? await this.repository.findProjectRole(user.id, channel.workspaceId, channel.projectId)
        : null;
    if (channel.type === 'PUBLIC' || (channel.type === 'PRIVATE' && projectRole === null)) {
      return this.canReadChannelFacts({ channel, workspaceRole, projectRole, channelRole: null });
    }
    const channelRole = await this.repository.findChannelRole(user.id, channel.id);
    return this.canReadChannelFacts({ channel, workspaceRole, projectRole, channelRole });
  }

  /** An active workspace member who also belongs to the project. */
  private async isProjectMember(
    user: { id: string },
    workspaceId: string,
    projectId: string,
  ): Promise<boolean> {
    return (
      (await this.getWorkspaceRole(user, workspaceId)) !== null &&
      (await this.repository.findProjectRole(user.id, workspaceId, projectId)) !== null
    );
  }

  /**
   * The channel the user may read, or 404 — a channel the caller cannot see is "not found"
   * (ADR-0002 §0: no existence leak).
   */
  async assertCanRead(user: { id: string }, channelId: string) {
    const channel = await this.repository.findChannel(channelId);
    if (!channel || !(await this.canReadChannel(user, channel))) {
      throw apiError(404, 'channel.not_found');
    }
    return channel;
  }

  /**
   * Ids of every channel `user` may read in the workspace — the filter for lists (ADR-0002 §4).
   * Empty for anyone outside the workspace.
   */
  async listReadableChannelIds(
    user: { id: string },
    workspaceId: string,
    projectId?: string,
  ): Promise<string[]> {
    if ((await this.getWorkspaceRole(user, workspaceId)) === null) return [];
    const rows = await this.repository.listReadableChannelIds(
      user.id,
      workspaceId,
      projectId,
      ActorContext.isImpersonating(),
    );
    return rows.map(({ id }) => id);
  }

  /**
   * Which of these projects `user` may read, from any workspaces: `can(user, 'project.read')` as a
   * list, not a new rule, with one read for all of them.
   */
  async listReadableProjectIds(
    user: { id: string },
    projectIds: readonly string[],
  ): Promise<string[]> {
    if (projectIds.length === 0) return [];
    const rows = await this.repository.listProjectRoles(user.id, projectIds);
    return rows
      .filter((row) => this.canReadProjectFacts(row.workspaceRole, row.projectRole))
      .map((row) => row.projectId);
  }

  /**
   * Ids of the workspace's projects whose content (tasks, decisions) `user` may read: the rule of
   * `canReadTaskFacts` and `canReadDecisionFacts` as a list, not a new one. A workspace admin
   * outside a project manages it without reading its content, so it is not listed. It says nothing
   * about the project's channels: those are `listReadableChannelIds`.
   */
  async listContentReadableProjectIds(
    user: { id: string },
    workspaceId: string,
    projectId?: string,
  ): Promise<string[]> {
    if ((await this.getWorkspaceRole(user, workspaceId)) === null) return [];
    const rows = await this.repository.listMemberProjectIds(user.id, workspaceId, projectId);
    return rows.map((row) => row.projectId);
  }

  /**
   * Ids of every channel `user` may read, in all their workspaces (ADR-0002 §4). Empty for a
   * deactivated account. Used to tell which channels a removal took away (`channel:removed`).
   */
  async listAllReadableChannelIds(user: { id: string }): Promise<string[]> {
    const rows = await this.repository.listAllReadableChannelIds(
      user.id,
      ActorContext.isImpersonating(),
    );
    return rows.map(({ id }) => id);
  }

  /**
   * Ids of the live sessions of the active users who may read the channel right now (ADR-0002 §4):
   * the recipients of its realtime events, read per event after the commit (ADR-0006 and its
   * amendment). A revoked or expired session is not among them, so its socket gets nothing even if
   * it is still connected.
   */
  async listReaderSessionIds(channelId: string): Promise<string[]> {
    const rows = await this.repository.listReaderSessionIds(channelId);
    return rows.map(({ id }) => id);
  }

  /**
   * `listReaderSessionIds` without the support sessions (UL-330). With `projectRepoId`, nobody once
   * the channel is not that repository's notification channel: its readers are project members, so
   * they pass `canSeeRepoFacts` under both visibilities. One query, one snapshot.
   */
  async listPeopleSessionIds(scope: {
    channelId: string;
    projectRepoId?: string;
  }): Promise<string[]> {
    const rows = await this.repository.listPeopleSessionIds(scope);
    return rows.map(({ id }) => id);
  }

  /** The ids among `sessionIds` that are still live, for the socket check of ADR-0006 (UL-810). */
  async listLiveSessionIds(sessionIds: string[]): Promise<string[]> {
    const rows = await this.repository.listLiveSessionIds(sessionIds);
    return rows.map(({ id }) => id);
  }

  /**
   * The ids among `userIds` that may read the channel right now, by the ADR-0002 §4 rule every
   * list and event recipient uses: who a mention may notify (UL-234). Pass the transaction's
   * client to decide inside it. No query for an empty list.
   */
  async filterChannelReaders(
    channelId: string,
    userIds: readonly string[],
    client?: Prisma.TransactionClient,
  ): Promise<string[]> {
    if (userIds.length === 0) return [];
    const rows = await this.repository.filterChannelReaders(channelId, userIds, client);
    return rows.map(({ id }) => id);
  }

  /**
   * The ids of everyone who may read the channel right now, by the same rule as
   * `filterChannelReaders`: who `<!here>` mentions (UL-235). Pass the transaction's client to
   * decide inside it.
   */
  async listChannelReaders(
    channelId: string,
    client?: Prisma.TransactionClient,
  ): Promise<string[]> {
    const rows = await this.repository.listChannelReaders(channelId, client);
    return rows.map(({ id }) => id);
  }

  /**
   * Ids of the live sessions of the active users who may read the tasks of the project right now
   * (`project.task.read`): the recipients of task events (UL-285), read per event after the commit
   * like `listReaderSessionIds` (ADR-0006), so a former project member gets nothing. With
   * `channelId`, only those who may also read that channel (one query, one snapshot).
   */
  async listProjectTaskReaderSessionIds(projectId: string, channelId?: string): Promise<string[]> {
    const rows = await this.repository.listProjectTaskReaderSessionIds(projectId, channelId);
    return rows.map(({ id }) => id);
  }
}
