import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { z } from 'zod';
import {
  type ChannelDetailsResponse,
  ChannelDetailsResponseSchema,
  type ChannelIdParams,
  ChannelIdParamsSchema,
  type ChannelInviteParams,
  ChannelInviteParamsSchema,
  type ChannelInviteResponse,
  ChannelInviteResponseSchema,
  type MemberListQuery,
  MemberListQuerySchema,
  type ChannelMemberParams,
  ChannelMemberParamsSchema,
  type ChannelMembersResponse,
  ChannelMembersResponseSchema,
  ChannelNameConflictResponseSchema,
  type ChannelResponse,
  ChannelResponseSchema,
  type CreateChannelInviteRequest,
  CreateChannelInviteRequestSchema,
  type CreateChannelRequest,
  CreateChannelRequestSchema,
  type CreateGroupConversationRequest,
  CreateGroupConversationRequestSchema,
  type CreateGroupConversationResponse,
  CreateGroupConversationResponseSchema,
  GroupConversationKeyUsedResponseSchema,
  HttpErrorResponse,
  type ListChannelInvitesResponse,
  ListChannelInvitesResponseSchema,
  type ListChannelsResponse,
  ListChannelsResponseSchema,
  type ListDirectMessagesResponse,
  ListDirectMessagesResponseSchema,
  type ListGroupConversationsResponse,
  ListGroupConversationsResponseSchema,
  type OpenDirectMessageRequest,
  OpenDirectMessageRequestSchema,
  type OpenDirectMessageResponse,
  OpenDirectMessageResponseSchema,
  type ProjectKeyParams,
  ProjectKeyParamsSchema,
  type UpdateChannelMemberRoleRequest,
  UpdateChannelMemberRoleRequestSchema,
  type UpdateChannelRequest,
  UpdateChannelRequestSchema,
  ValidationErrorResponse,
  type WorkspaceSlugParams,
  WorkspaceSlugParamsSchema,
  RateLimitedResponse,
} from '@app/contracts';
import { BLOCKED_MEMBERS_NOTE } from '../workspace/blocked-members-note.js';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { ChannelsService } from './channels.service.js';

/** HTTP adapter only (STACK §3.1): validation here, rules in ChannelsService and AccessService. */
@Controller('workspaces/:slug')
@ApiBearerAuth()
export class ChannelsController {
  constructor(private readonly channelsService: ChannelsService) {}

  @Get('direct-messages')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'List direct messages', operationId: 'Channel_listDirectMessages' })
  @ApiZodResponse(200, 'Direct messages', ListDirectMessagesResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  listDirectMessages(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListDirectMessagesResponse> {
    return this.channelsService.listDirectMessages(slug, user.id);
  }

  @Post('direct-messages')
  @RateLimit('conversation.open')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Open a direct message', operationId: 'Channel_openDirectMessage' })
  @ApiZodResponse(200, 'Opened direct message', OpenDirectMessageResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or user id', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', HttpErrorResponse)
  @ApiZodResponse(403, 'Cannot message yourself', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace or member not found', HttpErrorResponse)
  openDirectMessage(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @Body({ schema: OpenDirectMessageRequestSchema })
    { userId }: OpenDirectMessageRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<OpenDirectMessageResponse> {
    return this.channelsService.openDirectMessage(slug, user.id, userId);
  }

  @Get('group-conversations')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List group conversations',
    operationId: 'Channel_listGroupConversations',
  })
  @ApiZodResponse(200, 'Group conversations', ListGroupConversationsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  listGroupConversations(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListGroupConversationsResponse> {
    return this.channelsService.listGroupConversations(slug, user.id);
  }

  @Post('group-conversations')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Create a group conversation',
    operationId: 'Channel_createGroupConversation',
  })
  @ApiZodResponse(
    201,
    'Group conversation created, or the one already created for this clientRequestId',
    CreateGroupConversationResponseSchema,
  )
  @ApiZodResponse(
    400,
    'Invalid workspace slug or participant selection',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(401, 'Authentication required', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace or member not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'clientRequestId was already used: for other people, or for a group its author has left',
    GroupConversationKeyUsedResponseSchema,
  )
  createGroupConversation(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @Body({ schema: CreateGroupConversationRequestSchema }) input: CreateGroupConversationRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<CreateGroupConversationResponse> {
    return this.channelsService.createGroupConversation(slug, user.id, input);
  }

  @Post('projects/:key/channels')
  @RateLimit('create')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Create a channel in a project', operationId: 'Channel_create' })
  @ApiZodResponse(201, 'Channel created', ChannelResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid channel fields, workspace slug or project key',
    ValidationErrorResponse,
  )
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Channel creation forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  @ApiZodResponse(409, 'Channel name is already in use', ChannelNameConflictResponseSchema)
  createChannel(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Body({ schema: CreateChannelRequestSchema }) body: CreateChannelRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ChannelResponse> {
    return this.channelsService.createChannel(slug, key, body, user.id);
  }

  @Get('projects/:key/channels')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List the project channels the user may read',
    operationId: 'Channel_list',
  })
  @ApiZodResponse(200, 'Channels', ListChannelsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  listChannels(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListChannelsResponse> {
    return this.channelsService.listChannels(slug, key, user.id);
  }

  @Get('channels/:channelId/invites')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List pending private channel invitations',
    operationId: 'Channel_listInvites',
  })
  @ApiZodResponse(200, 'Pending channel invitations', ListChannelInvitesResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or channel id', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', HttpErrorResponse)
  @ApiZodResponse(403, 'Channel invitation access forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Channel not found', HttpErrorResponse)
  listInvites(
    @Param({ schema: ChannelIdParamsSchema }) { slug, channelId }: ChannelIdParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListChannelInvitesResponse> {
    return this.channelsService.listInvites(slug, channelId, user.id);
  }

  @Post('channels/:channelId/invites')
  @RateLimit('invite')
  @ApiZodResponse(429, 'Too many requests', RateLimitedResponse)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Invite a project member to a private channel',
    operationId: 'Channel_createInvite',
  })
  @ApiZodResponse(201, 'Channel invitation', ChannelInviteResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid workspace slug, channel id or recipient id',
    ValidationErrorResponse,
  )
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Channel invitation forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Channel or eligible recipient not found', HttpErrorResponse)
  @ApiZodResponse(409, 'Recipient already belongs to the channel', HttpErrorResponse)
  createInvite(
    @Param({ schema: ChannelIdParamsSchema }) { slug, channelId }: ChannelIdParams,
    @Body({ schema: CreateChannelInviteRequestSchema }) { recipientId }: CreateChannelInviteRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ChannelInviteResponse> {
    return this.channelsService.createInvite(slug, channelId, recipientId, user.id);
  }

  @Delete('channels/:channelId/invites/:inviteId')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Revoke a pending private channel invitation',
    operationId: 'Channel_revokeInvite',
  })
  @ApiResponse({ status: 204, description: 'Channel invitation revoked' })
  @ApiZodResponse(
    400,
    'Invalid workspace slug, channel id or invitation id',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', HttpErrorResponse)
  @ApiZodResponse(403, 'Channel invitation revocation forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Channel or invitation not found', HttpErrorResponse)
  revokeInvite(
    @Param({ schema: ChannelInviteParamsSchema })
    { slug, channelId, inviteId }: ChannelInviteParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.channelsService.revokeInvite(slug, channelId, inviteId, user.id);
  }

  @Post('channels/:channelId/invites/:inviteId/accept')
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Accept a private channel invitation',
    operationId: 'Channel_acceptInvite',
  })
  @ApiZodResponse(200, 'Joined channel', ChannelResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid workspace slug, channel id or invitation id',
    ValidationErrorResponse,
  )
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Invitation not found', HttpErrorResponse)
  @ApiZodResponse(410, 'Invitation expired', HttpErrorResponse)
  acceptInvite(
    @Param({ schema: ChannelInviteParamsSchema })
    { slug, channelId, inviteId }: ChannelInviteParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ChannelResponse> {
    return this.channelsService.acceptInvite(slug, channelId, inviteId, user.id);
  }

  @Get('channels/:channelId/members')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List members of a project channel',
    description: BLOCKED_MEMBERS_NOTE,
    operationId: 'Channel_listMembers',
  })
  @ApiZodResponse(200, 'Channel members', ChannelMembersResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid workspace slug, channel id or query parameter',
    ValidationErrorResponse,
  )
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Channel not found', HttpErrorResponse)
  listMembers(
    @Param({ schema: ChannelIdParamsSchema }) { slug, channelId }: ChannelIdParams,
    @Query({ schema: MemberListQuerySchema }) { includeBlocked }: MemberListQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ChannelMembersResponse> {
    return this.channelsService.listMembers(slug, channelId, user.id, includeBlocked);
  }

  @Delete('channels/:channelId/members/:userId')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Remove a member from a private channel',
    operationId: 'Channel_removeMember',
  })
  @ApiResponse({ status: 204, description: 'Channel member removed' })
  @ApiZodResponse(400, 'Invalid workspace slug, channel id or user id', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Channel member removal forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Channel or member not found', HttpErrorResponse)
  removeMember(
    @Param({ schema: ChannelMemberParamsSchema }) { slug, channelId, userId }: ChannelMemberParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.channelsService.removeMember(slug, channelId, user.id, userId);
  }

  @Patch('channels/:channelId/members/:userId')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Update a channel member role',
    operationId: 'Channel_updateMemberRole',
  })
  @ApiResponse({ status: 204, description: 'Channel member role updated' })
  @ApiZodResponse(400, 'Invalid channel member role or path parameters', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', HttpErrorResponse)
  @ApiZodResponse(403, 'Channel member role change forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Channel or member not found', HttpErrorResponse)
  @ApiZodResponse(409, 'The last channel admin cannot be demoted', HttpErrorResponse)
  updateMemberRole(
    @Param({ schema: ChannelMemberParamsSchema }) { slug, channelId, userId }: ChannelMemberParams,
    @Body({ schema: UpdateChannelMemberRoleRequestSchema }) body: UpdateChannelMemberRoleRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.channelsService.updateMemberRole(slug, channelId, user.id, userId, body);
  }

  @Post('channels/:channelId/leave')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Leave a private channel or a group conversation',
    operationId: 'Channel_leave',
  })
  @ApiResponse({ status: 204, description: 'Channel left' })
  @ApiZodResponse(400, 'Invalid workspace slug or channel id', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Channel not found', HttpErrorResponse)
  leaveChannel(
    @Param({ schema: ChannelIdParamsSchema }) { slug, channelId }: ChannelIdParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.channelsService.leaveChannel(slug, channelId, user.id);
  }

  @Get('channels/:channelId')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Get a channel by id', operationId: 'Channel_getById' })
  @ApiZodResponse(200, 'Channel', ChannelDetailsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or channel id', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Channel not found', HttpErrorResponse)
  getChannel(
    @Param({ schema: ChannelIdParamsSchema }) { slug, channelId }: ChannelIdParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ChannelDetailsResponse> {
    return this.channelsService.getChannel(slug, channelId, user.id);
  }

  @Patch('channels/:channelId')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Update a channel: rename, change description, or archive',
    operationId: 'Channel_update',
  })
  @ApiZodResponse(200, 'Channel updated', ChannelResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid channel fields, workspace slug or channel id',
    ValidationErrorResponse,
  )
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, message: true }),
  )
  @ApiZodResponse(403, 'Channel update forbidden or channel is archived', HttpErrorResponse)
  @ApiZodResponse(404, 'Channel not found', HttpErrorResponse)
  @ApiZodResponse(409, 'Channel name is already in use', ChannelNameConflictResponseSchema)
  updateChannel(
    @Param({ schema: ChannelIdParamsSchema }) { slug, channelId }: ChannelIdParams,
    @Body({ schema: UpdateChannelRequestSchema }) body: UpdateChannelRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ChannelResponse> {
    return this.channelsService.updateChannel(slug, channelId, body, user.id);
  }
}
