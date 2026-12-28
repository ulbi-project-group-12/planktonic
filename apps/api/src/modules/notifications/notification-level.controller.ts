import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation } from '@nestjs/swagger';
import {
  ChannelMessagesParams,
  HttpErrorResponse,
  type NotificationLevelResponse,
  NotificationLevelResponseSchema,
  type SetNotificationLevelRequest,
  SetNotificationLevelRequestSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { NotificationLevelService } from './notification-level.service.js';

const unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** The current user's notification level of a channel (UL-348). No route names another user. */
@Controller('channels/:channelId/notification-level')
@RequireAccess({ kind: 'authenticated' })
@ApiBearerAuth()
export class NotificationLevelController {
  constructor(private readonly levels: NotificationLevelService) {}

  @Get()
  @ApiOperation({
    summary: 'Read the notification level of a channel for the current user',
    operationId: 'NotificationLevel_get',
  })
  @ApiZodResponse(
    200,
    'The level that applies: the channel’s own, else its project’s, else `ALL`; `source` says which',
    NotificationLevelResponseSchema,
  )
  @ApiZodResponse(400, 'The channel id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'No such channel', HttpErrorResponse)
  get(
    @Param({ schema: ChannelMessagesParams }) { channelId }: ChannelMessagesParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<NotificationLevelResponse> {
    return this.levels.get(user.id, channelId);
  }

  @Put()
  @ApiOperation({
    summary: 'Set the notification level of a channel for the current user',
    description:
      '`ALL`: mentions and thread digests; `MENTIONS`: mentions only; `NONE`: no notifications ' +
      'from this channel. Applies to notifications made from now on; unread counters do not change.',
    operationId: 'NotificationLevel_set',
  })
  @ApiZodResponse(200, 'The stored level', NotificationLevelResponseSchema)
  @ApiZodResponse(400, 'Invalid channel id or level', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'No such channel', HttpErrorResponse)
  set(
    @Param({ schema: ChannelMessagesParams }) { channelId }: ChannelMessagesParams,
    @Body({ schema: SetNotificationLevelRequestSchema }) body: SetNotificationLevelRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<NotificationLevelResponse> {
    return this.levels.set(user.id, channelId, body);
  }

  /** Idempotent: a channel without its own level also answers `204`. */
  @Delete()
  @HttpCode(204)
  @ApiOperation({
    summary: 'Remove the channel’s own notification level for the current user',
    description: 'The level of its project applies again, or the default.',
    operationId: 'NotificationLevel_reset',
  })
  @ApiNoContentResponse({ description: 'The channel has no level of its own (any more)' })
  @ApiZodResponse(400, 'The channel id failed its contract', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'No such channel', HttpErrorResponse)
  async reset(
    @Param({ schema: ChannelMessagesParams }) { channelId }: ChannelMessagesParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    await this.levels.reset(user.id, channelId);
  }
}
