import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation } from '@nestjs/swagger';
import {
  type AddProjectMemberRequest,
  AddProjectMemberRequestSchema,
  type AddProjectMemberResponse,
  type ChangeProjectMemberRoleRequest,
  ChangeProjectMemberRoleRequestSchema,
  type ChangeWorkspaceMemberRoleRequest,
  ChangeWorkspaceMemberRoleRequestSchema,
  type CreateInviteRequest,
  CreateInviteRequestSchema,
  type CreateInviteResponse,
  CreateInviteResponseSchema,
  type CreateProjectRequest,
  CreateProjectRequestSchema,
  type CreateWorkspaceRequest,
  CreateWorkspaceRequestSchema,
  HttpErrorResponse,
  type MemberListQuery,
  MemberListQuerySchema,
  type ListInvitesResponse,
  ListInvitesResponseSchema,
  type ListProjectMemberCandidatesResponse,
  ListProjectMemberCandidatesResponseSchema,
  type ListProjectMembersResponse,
  ListProjectMembersResponseSchema,
  type ListProjectsResponse,
  ListProjectsResponseSchema,
  type ListWorkspaceMembersResponse,
  ListWorkspaceMembersResponseSchema,
  type ListWorkspacesResponse,
  ListWorkspacesResponseSchema,
  ProjectKeyConflictResponseSchema,
  type ProjectDetailsResponse,
  ProjectDetailsResponseSchema,
  type ProjectKeyParams,
  ProjectKeyParamsSchema,
  type ProjectMember,
  type ProjectMemberParams,
  ProjectMemberParamsSchema,
  ProjectMemberSchema,
  type ProjectResponse,
  ProjectResponseSchema,
  ProjectVersionConflictResponseSchema,
  type UpdateProjectRequest,
  UpdateProjectRequestSchema,
  type UpdateWorkspaceRequest,
  UpdateWorkspaceRequestSchema,
  ValidationErrorResponse,
  type WorkspaceDetailsResponse,
  WorkspaceDetailsResponseSchema,
  type WorkspaceMember,
  type WorkspaceMemberParams,
  WorkspaceMemberParamsSchema,
  WorkspaceMemberSchema,
  type WorkspacePresenceResponse,
  WorkspacePresenceResponseSchema,
  type WorkspaceResponse,
  WorkspaceResponseSchema,
  WorkspaceSlugConflictResponseSchema,
  type WorkspaceSlugParams,
  WorkspaceSlugParamsSchema,
  RateLimitedResponse,
} from '@app/contracts';
import { BLOCKED_MEMBERS_NOTE } from './blocked-members-note.js';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { WorkspaceService } from './workspace.service.js';

@Controller('workspaces')
@ApiBearerAuth()
export class WorkspaceController {
  constructor(private readonly workspaceService: WorkspaceService) {}

  @Get()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'List the current user’s workspaces', operationId: 'Workspace_list' })
  @ApiZodResponse(200, 'Workspaces', ListWorkspacesResponseSchema)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  list(@CurrentUser() user: AuthenticatedUser): Promise<ListWorkspacesResponse> {
    return this.workspaceService.listForUser(user.id);
  }

  @Get(':slug')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Get a workspace by slug', operationId: 'Workspace_getBySlug' })
  @ApiZodResponse(200, 'Workspace', WorkspaceDetailsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  getBySlug(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<WorkspaceDetailsResponse> {
    return this.workspaceService.getBySlugForUser(slug, user.id);
  }

  @Patch(':slug')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Update a workspace', operationId: 'Workspace_update' })
  @ApiZodResponse(200, 'Updated workspace', WorkspaceResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or name', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Workspace update forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  update(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @Body({ schema: UpdateWorkspaceRequestSchema }) body: UpdateWorkspaceRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<WorkspaceResponse> {
    return this.workspaceService.update(slug, body, user.id);
  }

  @Get(':slug/members')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List workspace members',
    description: BLOCKED_MEMBERS_NOTE,
    operationId: 'Workspace_listMembers',
  })
  @ApiZodResponse(200, 'Workspace members', ListWorkspaceMembersResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or query parameter', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  listMembers(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @Query({ schema: MemberListQuerySchema }) { includeBlocked }: MemberListQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListWorkspaceMembersResponse> {
    return this.workspaceService.listMembers(slug, user.id, includeBlocked);
  }

  @Get(':slug/presence')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List the workspace members who are online now',
    operationId: 'Workspace_getPresence',
  })
  @ApiZodResponse(200, 'Online members', WorkspacePresenceResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  @ApiZodResponse(503, 'Presence is unavailable', HttpErrorResponse)
  getPresence(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<WorkspacePresenceResponse> {
    return this.workspaceService.presenceSnapshot(slug, user.id);
  }

  @Delete(':slug/members/:userId')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Remove a workspace member', operationId: 'Workspace_removeMember' })
  @ApiNoContentResponse({ description: 'Member removed' })
  @ApiZodResponse(400, 'Invalid workspace slug or user ID', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Member removal forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace or member not found', HttpErrorResponse)
  @ApiZodResponse(409, 'Workspace membership changed concurrently', HttpErrorResponse)
  removeMember(
    @Param({ schema: WorkspaceMemberParamsSchema }) { slug, userId }: WorkspaceMemberParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.workspaceService.removeMember(slug, user.id, userId);
  }

  @Patch(':slug/members/:userId/role')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Change a workspace member role',
    operationId: 'Workspace_changeMemberRole',
  })
  @ApiZodResponse(200, 'Updated member', WorkspaceMemberSchema)
  @ApiZodResponse(400, 'Invalid workspace slug, user ID or role', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Role change forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace or member not found', HttpErrorResponse)
  @ApiZodResponse(409, 'Member role changed concurrently', HttpErrorResponse)
  changeMemberRole(
    @Param({ schema: WorkspaceMemberParamsSchema }) { slug, userId }: WorkspaceMemberParams,
    @Body({ schema: ChangeWorkspaceMemberRoleRequestSchema })
    { role }: ChangeWorkspaceMemberRoleRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<WorkspaceMember> {
    return this.workspaceService.changeMemberRole(slug, user.id, userId, role);
  }

  @Get(':slug/projects')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List accessible workspace projects',
    description:
      'Ordered by name, case-insensitively in the Russian collation (Cyrillic before Latin), then by key.',
    operationId: 'Project_list',
  })
  @ApiZodResponse(200, 'Projects', ListProjectsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  listProjects(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListProjectsResponse> {
    return this.workspaceService.listProjects(slug, user.id);
  }

  @Get(':slug/projects/:key')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Get a workspace project by key', operationId: 'Project_getByKey' })
  @ApiZodResponse(200, 'Project', ProjectDetailsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  getProject(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ProjectDetailsResponse> {
    return this.workspaceService.getProject(slug, key, user.id);
  }

  @Get(':slug/projects/:key/members')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List project members',
    description: BLOCKED_MEMBERS_NOTE,
    operationId: 'Project_listMembers',
  })
  @ApiZodResponse(200, 'List project members', ListProjectMembersResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid workspace slug, project key or query parameter',
    ValidationErrorResponse,
  )
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Permission denied', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  listProjectMembers(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Query({ schema: MemberListQuerySchema }) { includeBlocked }: MemberListQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListProjectMembersResponse> {
    return this.workspaceService.listProjectMembers(slug, key, user.id, includeBlocked);
  }

  @Get(':slug/projects/:key/member-candidates')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List project member candidates',
    operationId: 'Project_listMemberCandidates',
  })
  @ApiZodResponse(200, 'List project member candidates', ListProjectMemberCandidatesResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Permission denied', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  listProjectMemberCandidates(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListProjectMemberCandidatesResponse> {
    return this.workspaceService.listProjectMemberCandidates(slug, key, user.id);
  }

  @Post(':slug/projects/:key/members')
  @RateLimit('invite')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Add a workspace member to a project',
    operationId: 'Project_addMember',
  })
  @ApiZodResponse(201, 'Member added', ProjectMemberSchema)
  @ApiZodResponse(400, 'Invalid workspace slug, project key or user ID', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Adding project members forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or target workspace member not found', HttpErrorResponse)
  @ApiZodResponse(409, 'User is already a project member', HttpErrorResponse)
  addProjectMember(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Body({ schema: AddProjectMemberRequestSchema }) { userId }: AddProjectMemberRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<AddProjectMemberResponse> {
    return this.workspaceService.addProjectMember(slug, key, user.id, userId);
  }

  @Delete(':slug/projects/:key/members/:userId')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Remove a project member', operationId: 'Project_removeMember' })
  @ApiNoContentResponse({ description: 'Member removed' })
  @ApiZodResponse(400, 'Invalid workspace slug, project key or user ID', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Member removal forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace, project or member not found', HttpErrorResponse)
  removeProjectMember(
    @Param({ schema: ProjectMemberParamsSchema }) { slug, key, userId }: ProjectMemberParams,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<void> {
    return this.workspaceService.removeProjectMember(slug, key, actor.id, userId);
  }

  @Patch(':slug/projects/:key/members/:userId/role')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Change a project member role',
    operationId: 'Project_changeMemberRole',
  })
  @ApiZodResponse(200, 'Updated member', ProjectMemberSchema)
  @ApiZodResponse(
    400,
    'Invalid workspace slug, project key, user ID or role',
    ValidationErrorResponse,
  )
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Role change forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace, project or member not found', HttpErrorResponse)
  changeProjectMemberRole(
    @Param({ schema: ProjectMemberParamsSchema }) { slug, key, userId }: ProjectMemberParams,
    @Body({ schema: ChangeProjectMemberRoleRequestSchema })
    { role }: ChangeProjectMemberRoleRequest,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<ProjectMember> {
    return this.workspaceService.changeProjectMemberRole(slug, key, actor.id, userId, role);
  }

  @Post(':slug/projects/:key/leave')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Leave a workspace project', operationId: 'Project_leave' })
  @ApiNoContentResponse({ description: 'Left the project' })
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Leaving the project is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace or project not found', HttpErrorResponse)
  leaveProject(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() actor: AuthenticatedUser,
  ): Promise<void> {
    return this.workspaceService.leaveProject(slug, key, actor.id);
  }

  @Patch(':slug/projects/:key')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Update a workspace project', operationId: 'Project_update' })
  @ApiZodResponse(200, 'Updated project', ProjectResponseSchema)
  @ApiZodResponse(400, 'Invalid project fields or route parameters', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Project update forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'A field holds neither an expected value nor the new one',
    ProjectVersionConflictResponseSchema,
  )
  updateProject(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Body({ schema: UpdateProjectRequestSchema }) body: UpdateProjectRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    return this.workspaceService.updateProject(slug, key, body, user.id);
  }

  @Post(':slug/projects')
  @RateLimit('create')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Create a project in a workspace', operationId: 'Project_create' })
  @ApiZodResponse(201, 'Project created', ProjectResponseSchema)
  @ApiZodResponse(400, 'Invalid project fields or workspace slug', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Project creation forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  @ApiZodResponse(409, 'Project key is already in use', ProjectKeyConflictResponseSchema)
  createProject(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @Body({ schema: CreateProjectRequestSchema }) body: CreateProjectRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ProjectResponse> {
    return this.workspaceService.createProject(slug, body, user.id);
  }

  @Get(':slug/invites')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'List active workspace invitations', operationId: 'Invite_list' })
  @ApiZodResponse(200, 'Active invitations', ListInvitesResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Invitation list forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  listInvites(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListInvitesResponse> {
    return this.workspaceService.listInvites(slug, user.id);
  }

  @Post(':slug/invites')
  @RateLimit('invite')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Create a workspace invitation', operationId: 'Invite_create' })
  @ApiZodResponse(201, 'Invitation created', CreateInviteResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or invitation role', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Invitation creation forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  createInvite(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @Body({ schema: CreateInviteRequestSchema }) { role }: CreateInviteRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CreateInviteResponse> {
    return this.workspaceService.createInvite(slug, user.id, role);
  }

  @Post()
  // Bounds the attempts, so slugs cannot be tried out without end; WorkspaceService counts the
  // workspaces themselves against `workspace.create`.
  @RateLimit('create')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @RequireAccess({ kind: 'permission', permission: 'workspace.create' })
  @ApiZodResponse(403, 'Workspace creation forbidden', HttpErrorResponse)
  @ApiOperation({ summary: 'Create a workspace', operationId: 'Workspace_create' })
  @ApiZodResponse(201, 'Workspace created', WorkspaceResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace fields', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(409, 'Workspace slug is already in use', WorkspaceSlugConflictResponseSchema)
  create(
    @Body({ schema: CreateWorkspaceRequestSchema }) body: CreateWorkspaceRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<WorkspaceResponse> {
    return this.workspaceService.create(body, user.id);
  }
}
