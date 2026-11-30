import { createHash, randomBytes } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  type AcceptInviteOutcome,
  AcceptInviteOutcomeSchema,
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
  type ListProjectsResponse,
  ListProjectsResponseSchema,
  type ProjectKeyConflictResponse,
  type ProjectResponse,
  ProjectResponseSchema,
  type ProjectDetailsResponse,
  ProjectDetailsResponseSchema,
  type UpdateProjectRequest,
  type WorkspaceDetailsResponse,
  WorkspaceDetailsResponseSchema,
  type WorkspaceMember,
  WorkspaceMemberSchema,
  type WorkspaceResponse,
  WorkspaceResponseSchema,
  type WorkspaceSlugConflictResponse,
} from '@app/contracts';
import { AccessService } from '../../core/access/access.service.js';
import { requireActiveInvite } from './invite-status.js';
import { WorkspaceRepository } from './workspace.repository.js';

const INVITE_TTL_MS = 24 * 60 * 60 * 1_000;

function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class WorkspaceService {
  constructor(
    private readonly repository: WorkspaceRepository,
    private readonly access: AccessService,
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
      throw new NotFoundException('Workspace not found');
    }
    const role = await this.access.getWorkspaceRole({ id: userId }, workspace.id);
    if (!role) throw new NotFoundException('Workspace not found');
    const canCreateProject = await this.access.can({ id: userId }, 'project.create', {
      workspaceId: workspace.id,
    });
    return WorkspaceDetailsResponseSchema.parse({ ...workspace, role, canCreateProject });
  }

  async create(input: CreateWorkspaceRequest, userId: string): Promise<WorkspaceResponse> {
    const workspace = await this.repository.createWithOwner(input, userId);
    if (!workspace) {
      const response: WorkspaceSlugConflictResponse = {
        statusCode: 409,
        message: 'Workspace slug is already in use',
        error: 'Conflict',
        issues: [{ path: 'slug', message: 'This slug is already taken' }],
      };
      throw new ConflictException(response);
    }
    return WorkspaceResponseSchema.parse(workspace);
  }

  async listMembers(slug: string, userId: string): Promise<ListWorkspaceMembersResponse> {
    const workspace = await this.repository.findBySlug(slug);
    if (
      !workspace ||
      !(await this.access.can({ id: userId }, 'workspace.member.list', {
        workspaceId: workspace.id,
      }))
    ) {
      throw new NotFoundException('Workspace not found');
    }

    const members = await this.repository.listMembers(workspace.id);
    return ListWorkspaceMembersResponseSchema.parse(
      members.map(({ userId, role, user }) => ({ userId, role, name: user.name })),
    );
  }

  async removeMember(slug: string, actorId: string, targetUserId: string): Promise<void> {
    const workspace = await this.repository.findBySlug(slug);
    const actor = { id: actorId };
    if (
      !workspace ||
      !(await this.access.can(actor, 'workspace.read', { workspaceId: workspace.id }))
    ) {
      throw new NotFoundException('Workspace not found');
    }

    const workspaceId = workspace.id;
    const targetRole = await this.access.getWorkspaceRole({ id: targetUserId }, workspaceId);
    if (!targetRole) throw new NotFoundException('Workspace member not found');
    if (!(await this.access.can(actor, 'workspace.member.remove', { workspaceId, targetRole }))) {
      throw new ForbiddenException('Member removal forbidden');
    }

    const outcome = await this.repository.removeMember(
      workspaceId,
      targetUserId,
      targetRole,
      actorId,
      (actorRole) => this.access.canRemoveWorkspaceMember(actorRole, targetRole),
    );
    if (outcome === 'forbidden') throw new ForbiddenException('Member removal forbidden');
    if (outcome === 'conflict') {
      throw new ConflictException('Workspace membership changed concurrently');
    }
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
      throw new NotFoundException('Workspace not found');
    }

    const workspaceId = workspace.id;
    const targetRole = await this.access.getWorkspaceRole({ id: targetUserId }, workspaceId);
    if (!targetRole) throw new NotFoundException('Workspace member not found');
    if (
      !(await this.access.can(actor, 'workspace.member.role.change', {
        workspaceId,
        targetRole,
        newRole,
      }))
    ) {
      throw new ForbiddenException('Role change forbidden');
    }

    const updated = await this.repository.changeMemberRole(
      workspaceId,
      targetUserId,
      targetRole,
      newRole,
    );
    if (!updated) throw new ConflictException('Workspace member changed concurrently');
    return WorkspaceMemberSchema.parse({
      userId: updated.userId,
      name: updated.user.name,
      role: updated.role,
    });
  }

  async listProjects(slug: string, userId: string): Promise<ListProjectsResponse> {
    const workspace = await this.repository.findBySlug(slug);
    if (!workspace) throw new NotFoundException('Workspace not found');
    const scope = await this.access.projectReadScope({ id: userId }, workspace.id);
    if (!scope) throw new NotFoundException('Workspace not found');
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
    const scope = { workspaceId, projectId: project.id };
    const canEditProject = await this.access.can({ id: userId }, 'project.update', scope);
    const canCreateChannel = await this.canCreateChannel(userId, workspaceId, project.id);
    return ProjectDetailsResponseSchema.parse({ ...project, canEditProject, canCreateChannel });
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
      throw new ForbiddenException('Project update forbidden');
    }
    const updated = await this.repository.updateProject(
      workspaceId,
      project.id,
      userId,
      input,
      (workspaceRole, projectRole) => this.access.canUpdateProject(workspaceRole, projectRole),
    );
    if (updated === 'forbidden') throw new ForbiddenException('Project update forbidden');
    if (!updated) throw new NotFoundException('Project not found');
    // A workspace admin may edit a project without being its member: the flag is computed, not assumed.
    const canCreateChannel = await this.canCreateChannel(userId, workspaceId, project.id);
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
      throw new NotFoundException('Project not found');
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
      throw new NotFoundException('Workspace not found');
    }
    if (!(await this.access.can(user, 'project.create', { workspaceId: workspace.id }))) {
      throw new ForbiddenException('Project creation forbidden');
    }

    const project = await this.repository.createProjectWithAdmin(
      workspace.id,
      input,
      userId,
      (role) => this.access.canCreateProject(role),
    );
    if (project === undefined) throw new NotFoundException('Workspace not found');
    if (project === 'forbidden') throw new ForbiddenException('Project creation forbidden');
    if (!project) {
      const response: ProjectKeyConflictResponse = {
        statusCode: 409,
        message: 'Project key is already in use',
        error: 'Conflict',
        issues: [{ path: 'key', message: 'This key is already taken' }],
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
    if (!workspace) throw new NotFoundException('Workspace not found');

    const user = { id: userId };
    const scope = { workspaceId: workspace.id, targetRole: role };
    const refuse = async (): Promise<never> => {
      if (!(await this.access.can(user, 'workspace.read', scope))) {
        throw new NotFoundException('Workspace not found');
      }
      throw new ForbiddenException('Invitation creation forbidden');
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
        expiresAt: new Date(Date.now() + INVITE_TTL_MS),
      },
      (actorRole) => this.access.canCreateInvite(actorRole, role),
    );
    if (!created) await refuse();
    return { token, role };
  }

  async listInvites(slug: string, userId: string): Promise<ListInvitesResponse> {
    const workspace = await this.repository.findBySlug(slug);
    if (!workspace) throw new NotFoundException('Workspace not found');

    const user = { id: userId };
    if (
      !(await this.access.can(user, 'workspace.invite.list', {
        workspaceId: workspace.id,
        targetRole: 'MEMBER',
      }))
    ) {
      if (!(await this.access.can(user, 'workspace.read', { workspaceId: workspace.id }))) {
        throw new NotFoundException('Workspace not found');
      }
      throw new ForbiddenException('Invitation list forbidden');
    }

    const actorRole = await this.access.getWorkspaceRole(user, workspace.id);
    const roles = actorRole === 'OWNER' ? undefined : (['MEMBER'] as const);
    const invites = await this.repository.listActiveInvites(workspace.id, roles);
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
    if (!invite) throw new NotFoundException('Invite not found');

    const user = { id: userId };
    if (
      !(await this.access.can(user, 'workspace.invite.revoke', {
        workspaceId: invite.workspaceId,
        targetRole: invite.role,
      }))
    ) {
      if (!(await this.access.can(user, 'workspace.read', { workspaceId: invite.workspaceId }))) {
        throw new NotFoundException('Invite not found');
      }
      throw new ForbiddenException('Invitation revocation forbidden');
    }

    await this.repository.revokeInvite(inviteId);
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
    if (!allowed) throw new ForbiddenException('Invitation acceptance forbidden');

    return AcceptInviteOutcomeSchema.parse(await this.repository.acceptInvite(tokenHash, userId));
  }
}
