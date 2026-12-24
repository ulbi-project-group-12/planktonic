import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  ListNotificationsQuery,
  ListNotificationsResponse,
  ValidationErrorResponse,
  NotificationUnreadCountResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { NotificationCenterService } from './notification-center.service.js';

const unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** HTTP adapter only (STACK §3.1): the notification center of the current user (UL-341). */
@Controller('notifications')
@ApiBearerAuth()
export class NotificationsController {
  constructor(private readonly center: NotificationCenterService) {}

  @Get()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Your notifications, newest first',
    description:
      'Only the caller’s own notifications. `message` is null when its channel is no longer ' +
      'readable. Page with `nextCursor`.',
    operationId: 'Notification_list',
  })
  @ApiZodResponse(200, 'One page of your notifications', ListNotificationsResponse)
  @ApiZodResponse(400, 'Invalid cursor or limit', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  list(
    @Query({ schema: ListNotificationsQuery }) query: ListNotificationsQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListNotificationsResponse> {
    return this.center.list(user.id, query);
  }

  @Get('unread-count')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'How many unread notifications you have',
    operationId: 'Notification_getUnreadCount',
  })
  @ApiZodResponse(200, 'Your unread notification count', NotificationUnreadCountResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  unreadCount(@CurrentUser() user: AuthenticatedUser): Promise<NotificationUnreadCountResponse> {
    return this.center.unreadCount(user.id);
  }
}
