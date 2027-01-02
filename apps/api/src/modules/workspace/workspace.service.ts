import { createHash, randomBytes } from 'node:crypto';
import { ConflictException, Injectable, Logger } from '@nestjs/common';
import {
  CHANNEL_CHANGED_EVENT,
  CHANNEL_REMOVED_EVENT,
  DIRECT_MESSAGES_CHANGED_EVENT,
  PROJECT_ADDED_EVENT,
  PROJECT_CHANGED_EVENT,
  PROJECT_REMOVED_EVENT,
  TASK_UPDATED_EVENT,
  type AcceptInviteOutcome,
  AcceptInviteOutcomeSchema,
  type AddProjectMemberResponse,
  type ChangeWorkspaceMemberRoleRequest,
  type CreateInviteResponse,
  type CreateProjectRequest,
  type CreateWorkspaceRequest,
  type GetInviteResponse,
  GetInviteResponseSchema,
  type InviteRole,
  type ListInvitesResponse,
  ListInvitesResponseSchema,
  type ListWorkspaceMembersResponse,
  ListWorkspaceMembersResponseSchema,
  type ListWorkspacesResponse,
  ListWorkspacesResponseSchema,
  type ListProjectMemberCandidatesResponse,
  ListProjectMemberCandidatesResponseSchema,
  type ListProjectMembersResponse,
  ListProjectMembersResponseSchema,
  type ListProjectsResponse,
  ListProjectsResponseSchema,
  ProjectKey,
  type ProjectKeyConflictResponse,
  ProjectMemberSchema,
  type ProjectResponse,
  ProjectResponseSchema,
  ProjectVersionConflictResponseSchema,
  type ProjectDetailsResponse,
  ProjectDetailsResponseSchema,
  type UpdateProjectRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceDetailsResponse,
  WorkspaceDetailsResponseSchema,
  type WorkspaceMember,
  WorkspaceMemberSchema,
  type WorkspacePresenceResponse,
  WorkspacePresenceResponseSchema,
  type WorkspaceResponse,
  WorkspaceResponseSchema,
  type WorkspaceRole,
  WorkspaceSlug,
  type WorkspaceSlugConflictResponse,
  fieldConflictIssue,
} from '@app/contracts';
import { PresenceService } from '../../core/realtime/presence/presence.service.js';
import { RealtimePublisher } from '../../core/realtime/realtime-publisher.js';
import { userRoom } from '../../core/realtime/rooms.js';
import { AccessService } from '../../core/access/access.service.js';
import { withDeadlockRetry } from '../../core/prisma/deadlock.js';
import { aiOffered } from '../ai/ai-switch.js';
import { UserRateLimits } from '../../core/rate-limit/user-rate-limits.js';
import { requireActiveInvite } from './invite-status.js';
import { WorkspaceRepository } from './workspace.repository.js';
import { VoiceRevocationService } from '../voice/voice-revocation.service.js';
import type { UnassignedTask } from '../tasks/tasks.repository.js';
import { toPlaque } from '../tasks/task-realtime-payloads.js';
import { apiError, errorBody } from '../../core/errors/api-error.js';
import { SettingsService } from '../../core/settings/settings.service.js';

const HOUR_MS = 60 * 60 * 1_000;

function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class WorkspaceService {
  private readonly logger = new Logger(WorkspaceService.name);

  constructor(
    private readonly repository: WorkspaceRepository,
    private readonly access: AccessService,
    private readonly realtime: RealtimePublisher,
    private readonly voiceRevocations: VoiceRevocationService,
    private readonly presence: PresenceService,
    private readonly settings: SettingsService,
    private readonly limits: UserRateLimits,
  ) {}

  async listForUser(userId: string): Promise<ListWorkspacesResponse> {
    const workspaces = await this.repository.findAllForUser(userId);
    return ListWorkspacesResponseSchema.parse(workspaces);
  }

  async getBySlugForUser(slug: string, userId: string): Promise<WorkspaceDetailsResponse> {
    const workspace = await this.repository.findBySlug(slug);
    if (
      !workspace ||
      !(await this.access.can({ id: userId }, 'workspace.read', { workspaceId: workspace.id }))
    ) {
      throw apiError(404, 'workspace.not_found');
    }
    const role = await this.access.getWorkspaceRole({ id: userId }, workspace.id);
    if (!role) throw apiError(404, 'workspace.not_found');
    const canCreateProject = await this.access.can({ id: userId }, 'project.create', {
      workspaceId: workspace.id,
    });
    const aiEnabled = aiOffered(this.settings);
    return WorkspaceDetailsResponseSchema.parse({
      ...workspace,
      role,
      canCreateProject,
      aiEnabled,
    });
  }

  async create(input: CreateWorkspaceRequest, userId: string): Promise<WorkspaceResponse> {
    // A taken slug is an ordinary answer and spends nothing of the strict limit (UL-920). The unit
    // is spent before the insert, or requests sent at once would all pass: two for one free slug
    // cost two, and the one that loses the unique index gets the same 409.
    const workspace = (await this.repository.findBySlug(input.slug))
      ? null
      : await this.enforceAndCreate(input, userId);
    if (!workspace) {
      const response: WorkspaceSlugConflictResponse = {
        statusCode: 409,
        code: 'workspace.slug_taken',
        message: 'Workspace slug is already in use',
        error: 'Conflict',
        issues: [fieldConflictIssue('slug', 'workspace.slug_taken')],
      };
      throw new ConflictException(response);
    }
    return WorkspaceResponseSchema.parse(workspace);
  }

  private async enforceAndCreate(input: CreateWorkspaceRequest, userId: string) {
    await this.limits.enforce('workspace.create', userId);
    return this.repository.createWithOwner(input, userId);
  }

  async update(
    slug: string,
    input: UpdateWorkspaceRequest,
    userId: string,
  ): Promise<WorkspaceResponse> {
    const workspace = await this.repository.findBySlug(slug);
    const user = { id: userId };
    if (
      !workspace ||
      !(await this.access.can(user, 'workspace.read', { workspaceId: workspace.id }))
    ) {
      throw apiError(404, 'workspace.not_found');
    }
    if (!(await this.access.can(user, 'workspace.update', { workspaceId: workspace.id }))) {
      // Removed since the read check above: the workspace is hidden from them now.
      if (!(await this.access.can(user, 'workspace.read', { workspaceId: workspace.id }))) {
        throw apiError(404, 'workspace.not_found');
      }
      throw apiError(403, 'workspace.update_forbidden');
    }
    const updated = await this.repository.updateWorkspace(workspace.id, userId, input, (role) =>
      this.access.canUpdateWorkspace(role),
    );
    if (updated === 'forbidden') throw apiError(403, 'workspace.update_forbidden');
    if (!updated) throw apiError(404, 'workspace.not_found');
    return WorkspaceResponseSchema.parse(updated);
  }

  /**
   * `includeBlocked` adds the members with a blocked account whom the caller may remove, and their
   * blocked owner if they may remove anybody (UL-1106). Without the right it changes nothing.
   */
  async listMembers(
    slug: string,
    userId: string,
    includeBlocked = false,
  ): Promise<ListWorkspaceMembersResponse> {
    const workspace = await this.repository.findBySlug(slug);
    if (
      !workspace ||
      !(await this.access.can({ id: userId }, 'workspace.member.list', {
        workspaceId: workspace.id,
      }))
    ) {
      throw apiError(404, 'workspace.not_found');
    }

    const members = await this.repository.listMembers(
      workspace.id,
      includeBlocked ? await this.removableRoles(workspace.id, userId) : [],
    );
    return ListWorkspaceMembersResponseSchema.parse(
      members.map(({ blocked, ...member }) => ({ ...member, ...(blocked && { blocked }) })),
    );
  }

  private mayRemoveMember(workspaceId: string, actorId: string, targetRole: WorkspaceRole) {
    return this.access.can({ id: actorId }, 'workspace.member.remove', { workspaceId, targetRole });
  }

  /**
   * The roles whose blocked holders the caller sees: those they may remove. Nobody removes the
   * owner, but whoever removes members has to learn that the workspace needs a new one (UL-1097).
   */
  private async removableRoles(workspaceId: string, actorId: string): Promise<WorkspaceRole[]> {
    const roles: WorkspaceRole[] = [];
    for (const role of ['MEMBER', 'ADMIN'] as const) {
      if (await this.mayRemoveMember(workspaceId, actorId, role)) roles.push(role);
    }
    return roles.length > 0 ? [...roles, 'OWNER'] : [];
  }

  /**
   * `GET /workspaces/:slug/presence` (UL-237): the active members who are online now. The same
   * permission and the same 404 as the member list. Fails closed with 503 when presence cannot be
   * read: an empty list would show everybody offline.
   */
  async presenceSnapshot(slug: string, userId: string): Promise<WorkspacePresenceResponse> {
    const workspace = await this.repository.findBySlug(slug);
    if (
      !workspace ||
      !(await this.access.can({ id: userId }, 'workspace.member.list', {
        workspaceId: workspace.id,
      }))
    ) {
      throw apiError(404, 'workspace.not_found');
    }

    const members = await this.repository.listMembers(workspace.id);
    let onlineUserIds: string[];
    try {
      onlineUserIds = await this.presence.online(members.map((member) => member.userId));
    } catch (error) {
      this.logger.error(
        `Failed to read the presence of workspace ${workspace.id}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw apiError(503, 'service.unavailable');
    }
    return WorkspacePresenceResponseSchema.parse({ onlineUserIds });
  }

  /**
   * To somebody who may not remove the member. The member lists hide a blocked one from them, so the
   * answer is the one about a person who left: it must not tell that the account is blocked (rule P-4).
   */
  private async removalRefusal(workspaceId: string, targetUserId: string) {
    return (await this.access.getWorkspaceRole({ id: targetUserId }, workspaceId))
      ? apiError(403, 'workspace.member_remove_forbidden')
      : apiError(404, 'workspace.member_not_found');
  }

  async removeMember(slug: string, actorId: string, targetUserId: string): Promise<void> {
    const actor = { id: actorId };
    const userId = targetUserId.toLowerCase();
    // Re-run the whole operation (pre-checks and row locks) when PostgreSQL picks this
    // transaction as a deadlock victim; post-commit hints go out only once.
    const { workspace, readableBefore, outcome } = await withDeadlockRetry(async () => {
      const ws = await this.repository.findBySlug(slug);
      if (!ws || !(await this.access.can(actor, 'workspace.read', { workspaceId: ws.id }))) {
        throw apiError(404, 'workspace.not_found');
      }
      const workspaceId = ws.id;
      // A member whose account is blocked is removed like any other one (UL-1097).
      const targetRole = await this.repository.findMemberRole(workspaceId, targetUserId);
      if (!targetRole) throw apiError(404, 'workspace.member_not_found');
      if (!(await this.mayRemoveMember(workspaceId, actorId, targetRole))) {
        throw await this.removalRefusal(workspaceId, targetUserId);
      }

      // What the user may read here before the removal: `channel:removed` lists only channels from
      // this set, so it never names (or reveals) a private channel they never had.
      const before = await this.readableChannelsIn(workspaceId, userId);
      const removed = await this.repository.removeMember(
        workspaceId,
        targetUserId,
        targetRole,
        actorId,
        (actorRole) => this.access.canRemoveWorkspaceMember(actorRole, targetRole),
        (role) => this.access.projectReadScopeOf(role),
        (tx, channelIds) => this.voiceRevocations.record(tx, { channelIds, userId }),
      );
      return { workspace: ws, readableBefore: before, outcome: removed };
    });
    if (outcome === 'forbidden') throw await this.removalRefusal(workspace.id, targetUserId);
    if (outcome === 'conflict') {
      throw apiError(409, 'workspace.member_changed', {
        message: 'Workspace membership changed concurrently',
      });
    }
    // Joined with those read under the locks, as for a project: a blocked member reads nothing by
    // the access rule, and may be unblocked and back before this removal ends.
    const lost = [...new Set([...(readableBefore ?? []), ...outcome.readableChannelIds])];
    if (lost.length > 0) await this.announceLostChannels(workspace.id, userId, lost);
    // Voice revocations for every workspace channel committed with the membership removal and
    // are executed durably by the worker (UL-767); no post-commit voice list is needed.
    this.announceHandedOverChannels(workspace.slug, outcome.handedOver);
    void this.announceTaskUpdates(workspace.slug, outcome.affectedTasks);
    // UL-300: one event per project, as if they had left each: an open board, task or decision list
    // lets go of its data at once.
    for (const key of outcome.lostProjectKeys) {
      this.announceProjectRemoved(workspace.slug, key, userId, outcome.removedAt);
    }
    await this.announceConversationsChanged(workspace.id, workspace.slug, userId);
  }

  /** Channels of this workspace the user may read now, or null (logged) when that fails. */
  private async readableChannelsIn(
    workspaceId: string,
    userId: string,
    projectId?: string,
  ): Promise<string[] | null> {
    try {
      const [inWorkspace, readable] = await Promise.all([
        this.repository.listChannelIds(workspaceId, projectId),
        this.access.listAllReadableChannelIds({ id: userId }),
      ]);
      const readableIds = new Set(readable);
      return inWorkspace.filter((id) => readableIds.has(id));
    } catch (error) {
      this.logger.error(
        `Failed to read the channels of user:${userId} in workspace:${workspaceId}`,
        error instanceof Error ? error.stack : String(error),
      );
      return null;
    }
  }

  /**
   * After a committed removal, tells the user's open tabs which of the channels they could read
   * before it they can no longer read (`channel:removed`), so the sidebar and an open feed tidy
   * up. Access does not depend on it: channel events go to the readers' live sessions read per
   * message (ADR-0006), so a failure here is logged and costs only a stale sidebar.
   */
  private async announceLostChannels(
    workspaceId: string,
    userId: string,
    readableBefore: readonly string[],
  ): Promise<void> {
    const after = await this.readableChannelsIn(workspaceId, userId);
    if (!after) return;
    const stillReadable = new Set(after);
    const channelIds = readableBefore.filter((id) => !stillReadable.has(id));
    if (channelIds.length === 0) return;
    this.realtime.publish(userRoom(userId), CHANNEL_REMOVED_EVENT, { channelIds });
  }

  /**
   * After a committed removal, tells each member who got the admin role of a PRIVATE channel the
   * removed user administrated (ADR-0002 §6) that the channel changed (`channel:changed`), as a
   * promotion through the roster or a hand-over on leave does: their open tabs refetch the channel
   * and its roster. Only a UI hint, like `channel:removed`.
   */
  private announceHandedOverChannels(
    workspaceSlug: string,
    handedOver: readonly { channelId: string; userId: string }[],
  ): void {
    if (handedOver.length === 0) return;
    let slug: WorkspaceSlug;
    try {
      slug = WorkspaceSlug.parse(workspaceSlug);
    } catch (error) {
      this.logger.error(
        `Failed to announce handed-over channels in workspace:${workspaceSlug}`,
        error instanceof Error ? error.stack : String(error),
      );
      return;
    }
    for (const { channelId, userId } of handedOver) {
      this.realtime.publish(userRoom(userId), CHANNEL_CHANGED_EVENT, {
        workspaceSlug: slug,
        channelId,
      });
    }
  }

  /**
   * Refreshes DMs and groups after a committed workspace removal or rejoin. The publisher
   * sends to current readers (ADR-0006), including a returning member after access is restored.
   */
  private async announceConversationsChanged(
    workspaceId: string,
    workspaceSlug: string,
    userId: string,
  ): Promise<void> {
    let channelIds: string[];
    let slug: WorkspaceSlug;
    try {
      slug = WorkspaceSlug.parse(workspaceSlug);
      channelIds = await this.repository.listConversationIds(workspaceId, userId);
    } catch (error) {
      this.logger.error(
        `Failed to announce the conversations of user:${userId} in workspace:${workspaceId}`,
        error instanceof Error ? error.stack : String(error),
      );
      return;
    }
    await Promise.all(
      channelIds.map((channelId) =>
        this.realtime.publishToChannel(channelId, DIRECT_MESSAGES_CHANGED_EVENT, {
          workspaceSlug: slug,
          channelId,
        }),
      ),
    );
  }

  async changeMemberRole(
    slug: string,
    actorId: string,
    targetUserId: string,
    newRole: ChangeWorkspaceMemberRoleRequest['role'],
  ): Promise<WorkspaceMember> {
    const workspace = await this.repository.findBySlug(slug);
    const actor = { id: actorId };
    if (
      !workspace ||
      !(await this.access.can(actor, 'workspace.read', { workspaceId: workspace.id }))
    ) {
      throw apiError(404, 'workspace.not_found');
    }

    const workspaceId = workspace.id;
    const targetRole = await this.access.getWorkspaceRole({ id: targetUserId }, workspaceId);
    if (!targetRole) throw apiError(404, 'workspace.member_not_found');
    if (
      !(await this.access.can(actor, 'workspace.member.role.change', {
        workspaceId,
        targetRole,
        newRole,
      }))
    ) {
      throw apiError(403, 'workspace.role_change_forbidden');
    }

    const updated = await this.repository.changeMemberRole(
      workspaceId,
      targetUserId,
      targetRole,
      newRole,
      actorId,
      (actorRole) => this.access.canChangeWorkspaceMemberRole(actorRole, targetRole, newRole),
    );
    if (updated === 'forbidden') throw apiError(403, 'workspace.role_change_forbidden');
    if (!updated) throw apiError(409, 'workspace.member_changed');
    return WorkspaceMemberSchema.parse({
      userId: updated.userId,
      name: updated.user.name,
      role: updated.role,
    });
  }

  async listProjects(slug: string, userId: string): Promise<ListProjectsResponse> {
    const workspace = await this.repository.findBySlug(slug);
    if (!workspace) throw apiError(404, 'workspace.not_found');
    const scope = await this.access.projectReadScope({ id: userId }, workspace.id);
    if (!scope) throw apiError(404, 'workspace.not_found');
    const projects = await this.repository.listProjects(workspace.id, userId, scope === 'member');
    return ListProjectsResponseSchema.parse(
      projects.map(({ can_create_channel, ...project }) => ({
        ...project,
        canCreateChannel: can_create_channel,
      })),
    );
  }

  async getProject(slug: string, key: string, userId: string): Promise<ProjectDetailsResponse> {
    const { workspaceId, project } = await this.findReadableProject(slug, key, userId);
    const capabilities = await this.access.projectCapabilities(
      { id: userId },
      workspaceId,
      project.id,
    );
    return ProjectDetailsResponseSchema.parse({ ...project, ...capabilities });
  }

  /** `includeBlocked` as in `listMembers`: whoever may remove a project member removes any of them. */
  async listProjectMembers(
    slug: string,
    key: string,
    userId: string,
    includeBlocked = false,
  ): Promise<ListProjectMembersResponse> {
    const { workspaceId, project } = await this.findReadableProject(slug, key, userId);
    // Today `project.member.list` equals `project.read`; this 403 keeps the list closed if they diverge.
    if (
      !(await this.access.can({ id: userId }, 'project.member.list', {
        workspaceId,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'project.member_list_forbidden');
    }
    const members = await this.repository.listProjectMembers(
      workspaceId,
      project.id,
      includeBlocked && (await this.mayRemoveProjectMember(workspaceId, project.id, userId)),
    );
    return ListProjectMembersResponseSchema.parse(
      members.map(({ blocked, ...member }) => ({
        ...member,
        avatarUrl: null,
        ...(blocked && { blocked }),
      })),
    );
  }

  private mayRemoveProjectMember(workspaceId: string, projectId: string, actorId: string) {
    return this.access.can({ id: actorId }, 'project.member.remove', { workspaceId, projectId });
  }

  async listProjectMemberCandidates(
    slug: string,
    key: string,
    userId: string,
  ): Promise<ListProjectMemberCandidatesResponse> {
    const { workspaceId, project } = await this.findReadableProject(slug, key, userId);
    if (
      !(await this.access.can({ id: userId }, 'project.member.add', {
        workspaceId,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'project.member_add_forbidden');
    }
    const candidates = await this.repository.listProjectMemberCandidates(workspaceId, project.id);
    return ListProjectMemberCandidatesResponseSchema.parse(
      candidates.map(({ userId, user }) => ({ userId, name: user.name, avatarUrl: null })),
    );
  }

  async addProjectMember(
    slug: string,
    key: string,
    actorId: string,
    targetUserId: string,
  ): Promise<AddProjectMemberResponse> {
    const { workspaceId, project } = await this.findReadableProject(slug, key, actorId);
    if (
      !(await this.access.can({ id: actorId }, 'project.member.add', {
        workspaceId,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'project.member_add_forbidden');
    }

    const normalizedTargetId = targetUserId.toLowerCase();
    const outcome = await this.repository.addProjectMember(
      workspaceId,
      project.id,
      actorId,
      normalizedTargetId,
      (workspaceRole, projectRole) => this.access.canUpdateProject(workspaceRole, projectRole),
      (tx, channelIds) =>
        this.voiceRevocations.rotate(tx, { channelIds, userId: normalizedTargetId }),
    );

    if (outcome === 'not_found') throw apiError(404, 'project.not_found');
    if (outcome === 'forbidden') throw apiError(403, 'project.member_add_forbidden');
    if (outcome === 'target_not_member') throw apiError(404, 'workspace.member_not_found');
    if (outcome === 'already_member') throw apiError(409, 'project.already_member');

    let workspaceSlug: WorkspaceSlug;
    let projectKey: ProjectKey;
    try {
      workspaceSlug = WorkspaceSlug.parse(slug);
      projectKey = ProjectKey.parse(key);
    } catch (error) {
      this.logger.error(
        `Failed to parse project:added room payload for ${slug}/${key}`,
        error instanceof Error ? error.stack : String(error),
      );
      return ProjectMemberSchema.parse({ ...outcome, avatarUrl: null, role: 'MEMBER' });
    }

    this.realtime.publish(userRoom(normalizedTargetId), PROJECT_ADDED_EVENT, {
      workspaceSlug,
      projectKey,
      addedAt: outcome.addedAt.toISOString(),
    });
    return ProjectMemberSchema.parse({ ...outcome, avatarUrl: null, role: 'MEMBER' });
  }

  async changeProjectMemberRole(
    slug: string,
    key: string,
    actorId: string,
    targetUserId: string,
    role: 'ADMIN' | 'MEMBER',
  ) {
    const normalizedTargetId = targetUserId.toLowerCase();
    // Role changes can deadlock with concurrent role changes or member removals; retry the whole
    // operation, access checks included, and announce once after the commit.
    const outcome = await withDeadlockRetry(async () => {
      const { workspaceId, project } = await this.findReadableProject(slug, key, actorId);
      if (
        !(await this.access.can({ id: actorId }, 'project.member.role.change', {
          workspaceId,
          projectId: project.id,
        }))
      ) {
        throw apiError(403, 'project.member_role_change_forbidden');
      }

      return this.repository.changeProjectMemberRole(
        workspaceId,
        project.id,
        actorId,
        normalizedTargetId,
        role,
        (workspaceRole, projectRole) => this.access.canUpdateProject(workspaceRole, projectRole),
      );
    });

    if (outcome === 'not_found') throw apiError(404, 'project.not_found');
    if (outcome === 'forbidden') throw apiError(403, 'project.member_role_change_forbidden');
    if (outcome === 'member_not_found') throw apiError(404, 'project.member_not_found');

    if (outcome.changed) {
      let workspaceSlug: WorkspaceSlug;
      let projectKey: ProjectKey;
      try {
        workspaceSlug = WorkspaceSlug.parse(slug);
        projectKey = ProjectKey.parse(key);
      } catch (error) {
        this.logger.error(
          `Failed to parse project:changed room payload for ${slug}/${key}`,
          error instanceof Error ? error.stack : String(error),
        );
        return ProjectMemberSchema.parse({
          userId: outcome.userId,
          name: outcome.name,
          avatarUrl: null,
          role: outcome.role,
        });
      }

      this.realtime.publish(userRoom(normalizedTargetId), PROJECT_CHANGED_EVENT, {
        workspaceSlug,
        projectKey,
      });
    }

    return ProjectMemberSchema.parse({
      userId: outcome.userId,
      name: outcome.name,
      avatarUrl: null,
      role: outcome.role,
    });
  }

  async removeProjectMember(
    slug: string,
    key: string,
    actorId: string,
    targetUserId: string,
  ): Promise<void> {
    const normalizedTargetId = targetUserId.toLowerCase();
    // A cross PRIVATE hand-over can deadlock with another removal (`40P01`): retry the whole
    // operation, access checks included, and announce once after the commit.
    const { workspaceId, project, readableBefore, outcome } = await withDeadlockRetry(async () => {
      const readable = await this.findReadableProject(slug, key, actorId);
      if (
        !(await this.mayRemoveProjectMember(readable.workspaceId, readable.project.id, actorId))
      ) {
        throw apiError(403, 'project.member_remove_forbidden');
      }

      const before = await this.readableChannelsIn(
        readable.workspaceId,
        normalizedTargetId,
        readable.project.id,
      );
      const removed = await this.repository.removeProjectMember(
        readable.workspaceId,
        readable.project.id,
        actorId,
        normalizedTargetId,
        'admin_remove',
        (workspaceRole, projectRole) => this.access.canUpdateProject(workspaceRole, projectRole),
        (tx, channelIds) =>
          this.voiceRevocations.record(tx, { channelIds, userId: normalizedTargetId }),
      );
      return {
        workspaceId: readable.workspaceId,
        project: readable.project,
        readableBefore: before,
        outcome: removed,
      };
    });

    if (outcome === 'not_found') throw apiError(404, 'project.not_found');
    if (outcome === 'forbidden') throw apiError(403, 'project.member_remove_forbidden');
    if (outcome === 'member_not_found') throw apiError(404, 'project.member_not_found');

    await this.announceProjectDeparture(
      { slug, key, workspaceId, projectId: project.id },
      normalizedTargetId,
      readableBefore ?? [],
      outcome,
    );
  }

  async leaveProject(slug: string, key: string, actorId: string): Promise<void> {
    const normalizedActorId = actorId.toLowerCase();
    const { workspaceId, project, readableBefore, outcome } = await withDeadlockRetry(async () => {
      const readable = await this.findReadableProject(slug, key, actorId);
      if (
        !(await this.access.can({ id: actorId }, 'project.leave', {
          workspaceId: readable.workspaceId,
          projectId: readable.project.id,
        }))
      ) {
        throw apiError(403, 'project.leave_forbidden');
      }

      const before = await this.readableChannelsIn(
        readable.workspaceId,
        normalizedActorId,
        readable.project.id,
      );
      const removed = await this.repository.removeProjectMember(
        readable.workspaceId,
        readable.project.id,
        normalizedActorId,
        normalizedActorId,
        'self_leave',
        () => false,
        (tx, channelIds) =>
          this.voiceRevocations.record(tx, { channelIds, userId: normalizedActorId }),
      );
      return {
        workspaceId: readable.workspaceId,
        project: readable.project,
        readableBefore: before,
        outcome: removed,
      };
    });

    if (outcome === 'not_found') throw apiError(404, 'project.not_found');
    if (outcome === 'forbidden') throw apiError(403, 'project.leave_forbidden');
    if (outcome === 'member_not_found') throw apiError(404, 'project.member_not_found');

    await this.announceProjectDeparture(
      { slug, key, workspaceId, projectId: project.id },
      normalizedActorId,
      readableBefore ?? [],
      outcome,
    );
  }

  /**
   * UL-571: everything that follows a committed removal or leave. The channels read before the
   * transaction are joined with those it read under its locks, so a channel created in between is
   * announced as lost too. Voice revocations were already written inside the transaction (UL-767).
   */
  private async announceProjectDeparture(
    project: { slug: string; key: string; workspaceId: string; projectId: string },
    userId: string,
    readableBefore: readonly string[],
    outcome: Exclude<Awaited<ReturnType<WorkspaceRepository['removeProjectMember']>>, string>,
  ): Promise<void> {
    const { slug, key, workspaceId } = project;
    await this.announceLostChannels(workspaceId, userId, [
      ...new Set([...readableBefore, ...outcome.readableChannelIds]),
    ]);
    this.announceHandedOverChannels(slug, outcome.handedOver);
    void this.announceTaskUpdates(slug, outcome.affectedTasks);
    this.announceProjectRemoved(slug, key, userId, outcome.removedAt);
  }

  /**
   * UL-571: tells the remaining task readers that the removed member's tasks lost their assignee.
   * Not awaited by the request, and sent one by one: every publish reads its recipients from the
   * database, and a member may have held hundreds of tasks.
   */
  private async announceTaskUpdates(
    workspaceSlug: string,
    affectedTasks: readonly UnassignedTask[],
  ): Promise<void> {
    if (affectedTasks.length === 0) return;
    let slug: WorkspaceSlug;
    try {
      slug = WorkspaceSlug.parse(workspaceSlug);
    } catch (error) {
      this.logger.error(
        `Failed to parse task:updated payload for ${workspaceSlug}`,
        error instanceof Error ? error.stack : String(error),
      );
      return;
    }
    for (const task of affectedTasks) {
      await this.realtime.publishToTaskReaders({ projectId: task.projectId }, TASK_UPDATED_EVENT, {
        workspaceSlug: slug,
        task: toPlaque({
          projectKey: task.projectKey,
          number: task.number,
          title: task.title,
          column: { category: task.status },
        }),
        version: task.version,
      });
    }
  }

  /**
   * UL-571: tells the user's open tabs that their membership in the project ended, or with it the
   * whole workspace (UL-300; then also a project they read only by their workspace role). The project may
   * still be visible to a workspace owner or admin without a project membership, so the client
   * refetches both the list and the detail and lets the fresh access decide what stays on screen.
   */
  private announceProjectRemoved(
    workspaceSlug: string,
    projectKey: string,
    userId: string,
    removedAt: Date,
  ): void {
    let slug: WorkspaceSlug;
    let key: ProjectKey;
    try {
      slug = WorkspaceSlug.parse(workspaceSlug);
      key = ProjectKey.parse(projectKey);
    } catch (error) {
      this.logger.error(
        `Failed to parse project:removed payload for ${workspaceSlug}/${projectKey}`,
        error instanceof Error ? error.stack : String(error),
      );
      return;
    }
    this.realtime.publish(userRoom(userId), PROJECT_REMOVED_EVENT, {
      workspaceSlug: slug,
      projectKey: key,
      removedAt: removedAt.toISOString(),
    });
  }

  async updateProject(
    slug: string,
    key: string,
    input: UpdateProjectRequest,
    userId: string,
  ): Promise<ProjectResponse> {
    const { workspaceId, project } = await this.findReadableProject(slug, key, userId);
    if (
      !(await this.access.can({ id: userId }, 'project.update', {
        workspaceId,
        projectId: project.id,
      }))
    ) {
      throw apiError(403, 'project.update_forbidden');
    }
    const updated = await this.repository.updateProject(
      workspaceId,
      project.id,
      userId,
      input,
      (workspaceRole, projectRole) => this.access.canUpdateProject(workspaceRole, projectRole),
    );
    if (updated === 'forbidden') throw apiError(403, 'project.update_forbidden');
    if (!updated) throw apiError(404, 'project.not_found');
    // A workspace admin may edit a project without being its member: the flag is computed, not assumed.
    const canCreateChannel = await this.canCreateChannel(userId, workspaceId, project.id);
    if ('conflict' in updated) {
      throw new ConflictException(
        ProjectVersionConflictResponseSchema.parse({
          ...errorBody(409, 'project.version_conflict'),
          project: { ...updated.conflict, canCreateChannel },
        }),
      );
    }
    return ProjectResponseSchema.parse({ ...updated, canCreateChannel });
  }

  private canCreateChannel(userId: string, workspaceId: string, projectId: string) {
    return this.access.can({ id: userId }, 'channel.create', { workspaceId, projectId });
  }

  private async findReadableProject(slug: string, key: string, userId: string) {
    const workspace = await this.repository.findBySlug(slug);
    const project = workspace && (await this.repository.findProjectByKey(workspace.id, key));
    const user = { id: userId };
    if (
      !workspace ||
      !project ||
      !(await this.access.can(user, 'project.read', {
        workspaceId: workspace.id,
        projectId: project.id,
      }))
    ) {
      throw apiError(404, 'project.not_found');
    }
    return { workspaceId: workspace.id, project };
  }

  async createProject(
    slug: string,
    input: CreateProjectRequest,
    userId: string,
  ): Promise<ProjectResponse> {
    const workspace = await this.repository.findBySlug(slug);
    const user = { id: userId };
    if (
      !workspace ||
      !(await this.access.can(user, 'workspace.read', { workspaceId: workspace.id }))
    ) {
      throw apiError(404, 'workspace.not_found');
    }
    if (!(await this.access.can(user, 'project.create', { workspaceId: workspace.id }))) {
      throw apiError(403, 'project.create_forbidden');
    }

    const project = await this.repository.createProjectWithAdmin(
      workspace.id,
      input,
      userId,
      (role) => this.access.canCreateProject(role),
    );
    if (project === undefined) throw apiError(404, 'workspace.not_found');
    if (project === 'forbidden') throw apiError(403, 'project.create_forbidden');
    if (!project) {
      const response: ProjectKeyConflictResponse = {
        statusCode: 409,
        code: 'project.key_taken',
        message: 'Project key is already in use',
        error: 'Conflict',
        issues: [fieldConflictIssue('key', 'project.key_taken')],
      };
      throw new ConflictException(response);
    }
    // The creator is the project's admin, so channel creation is open to them.
    return ProjectResponseSchema.parse({ ...project, canCreateChannel: true });
  }

  async createInvite(
    slug: string,
    userId: string,
    role: InviteRole,
  ): Promise<CreateInviteResponse> {
    const workspace = await this.repository.findBySlug(slug);
    if (!workspace) throw apiError(404, 'workspace.not_found');

    const user = { id: userId };
    const scope = { workspaceId: workspace.id, targetRole: role };
    const refuse = async (): Promise<never> => {
      if (!(await this.access.can(user, 'workspace.read', scope))) {
        throw apiError(404, 'workspace.not_found');
      }
      throw apiError(403, 'invite.create_forbidden');
    };
    if (!(await this.access.can(user, 'workspace.invite.create', scope))) await refuse();

    const token = randomBytes(32).toString('base64url');
    // The role is checked again under a row lock: the creator may have been removed or demoted
    // since the check above, and a link written after their removal would let them back in.
    const created = await this.repository.createInvite(
      {
        workspaceId: workspace.id,
        createdById: userId,
        role,
        tokenHash: hashInviteToken(token),
        expiresAt: new Date(Date.now() + this.settings.get('access.invite_ttl_hours') * HOUR_MS),
      },
      (actorRole) => this.access.canCreateInvite(actorRole, role),
    );
    if (!created) await refuse();
    return { token, role };
  }

  async listInvites(slug: string, userId: string): Promise<ListInvitesResponse> {
    const workspace = await this.repository.findBySlug(slug);
    if (!workspace) throw apiError(404, 'workspace.not_found');

    const user = { id: userId };
    if (
      !(await this.access.can(user, 'workspace.invite.list', {
        workspaceId: workspace.id,
        targetRole: 'MEMBER',
      }))
    ) {
      if (!(await this.access.can(user, 'workspace.read', { workspaceId: workspace.id }))) {
        throw apiError(404, 'workspace.not_found');
      }
      throw apiError(403, 'invite.list_forbidden');
    }

    const active = await this.repository.listActiveInvites(workspace.id);
    // Asked after the rows are read: a former owner whose transfer (UL-877) committed meanwhile
    // must not see an ADMIN invite of the new one.
    const seesAll = await this.access.can(user, 'workspace.invite.list', {
      workspaceId: workspace.id,
      targetRole: 'ADMIN',
    });
    const invites = active.filter(({ role }) => seesAll || role === 'MEMBER');
    return ListInvitesResponseSchema.parse(
      invites.map((invite) => ({
        ...invite,
        createdAt: invite.createdAt.toISOString(),
        expiresAt: invite.expiresAt.toISOString(),
      })),
    );
  }

  async revokeInvite(inviteId: string, userId: string): Promise<void> {
    const invite = await this.repository.findInviteById(inviteId);
    if (!invite) throw apiError(404, 'invite.not_found');

    const user = { id: userId };
    const refuse = async (): Promise<never> => {
      if (!(await this.access.can(user, 'workspace.read', { workspaceId: invite.workspaceId }))) {
        throw apiError(404, 'invite.not_found');
      }
      throw apiError(403, 'invite.revoke_forbidden');
    };
    if (
      !(await this.access.can(user, 'workspace.invite.revoke', {
        workspaceId: invite.workspaceId,
        targetRole: invite.role,
      }))
    ) {
      await refuse();
    }

    const revoked = await this.repository.revokeInvite(invite, userId, (role) =>
      this.access.canRevokeInvite(role, invite.role),
    );
    if (!revoked) await refuse();
  }

  async getInvite(token: string): Promise<GetInviteResponse> {
    const invite = requireActiveInvite(await this.repository.findInvite(hashInviteToken(token)));

    return GetInviteResponseSchema.parse({
      workspaceName: invite.workspace.name,
      workspaceSlug: invite.workspace.slug,
      role: invite.role,
    });
  }

  async acceptInvite(token: string, userId: string): Promise<AcceptInviteOutcome> {
    const tokenHash = hashInviteToken(token);
    requireActiveInvite(await this.repository.findInvite(tokenHash));
    const allowed = await this.access.can({ id: userId }, 'workspace.invite.accept', {
      invitation: { valid: true, email: null },
    });
    if (!allowed) throw apiError(403, 'invite.accept_forbidden');

    const { workspaceId, ...accepted } = await this.repository.acceptInvite(
      tokenHash,
      userId,
      (tx, channelIds) =>
        this.voiceRevocations.rotate(tx, { channelIds, userId: userId.toLowerCase() }),
    );
    if (accepted.outcome === 'joined') {
      // A member who comes back can be written to again in their old DMs (UL-181).
      await this.announceConversationsChanged(
        workspaceId,
        accepted.workspaceSlug,
        userId.toLowerCase(),
      );
    }
    return AcceptInviteOutcomeSchema.parse(accepted);
  }
}
