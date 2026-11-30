import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type ChannelIdParams,
  ChannelIdParamsSchema,
  ChannelNameConflictResponseSchema,
  type ChannelResponse,
  ChannelResponseSchema,
  type CreateChannelRequest,
  CreateChannelRequestSchema,
  HttpErrorResponse,
  type ListChannelsResponse,
  ListChannelsResponseSchema,
  type ProjectKeyParams,
  ProjectKeyParamsSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { ChannelsService } from './channels.service.js';

/** HTTP adapter only (STACK §3.1): validation here, rules in ChannelsService and AccessService. */
@Controller('workspaces/:slug')
@ApiBearerAuth()
export class ChannelsController {
  constructor(private readonly channelsService: ChannelsService) {}

  @Post('projects/:key/channels')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Create a public channel in a project', operationId: 'Channel_create' })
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

  @Get('channels/:channelId')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Get a channel by id', operationId: 'Channel_getById' })
  @ApiZodResponse(200, 'Channel', ChannelResponseSchema)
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
  ): Promise<ChannelResponse> {
    return this.channelsService.getChannel(slug, channelId, user.id);
  }
}
