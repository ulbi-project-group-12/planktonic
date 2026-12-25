import { Controller, Get, Param, Patch, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  ListNotificationsQuery,
  ListNotificationsResponse,
  ValidationErrorResponse,
  NotificationReadAllResponse,
  NotificationReadParams,
  NotificationReadResponse,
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
      'readable, `task` when the task is gone or no longer readable. Page with `nextCursor`.',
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

  @Patch('read-all')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Read all your notifications',
    description:
      'Marks every unread notification created at or before this request read at that instant. ' +
      'A notification created after the click stays unread. Repeating the request is safe: it ' +
      'answers how many rows this request marked and emits no event when that is zero.',
    operationId: 'Notification_markAllRead',
  })
  @ApiZodResponse(
    200,
    'The read-all cutoff and how many rows it marked',
    NotificationReadAllResponse,
  )
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  markAllRead(@CurrentUser() user: AuthenticatedUser): Promise<NotificationReadAllResponse> {
    return this.center.markAllRead(user.id);
  }

  @Patch(':id/read')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Read one of your notifications',
    description:
      'Marks the caller’s own notification read. The same request repeated keeps the first readAt ' +
      'and emits no second event. Somebody else’s notification is indistinguishable from one that ' +
      'does not exist and answers 404.',
    operationId: 'Notification_markRead',
  })
  @ApiZodResponse(200, 'The stored read mark', NotificationReadResponse)
  @ApiZodResponse(400, 'Invalid notification id', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'Notification not found', HttpErrorResponse)
  markRead(
    @Param({ schema: NotificationReadParams }) params: NotificationReadParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<NotificationReadResponse> {
    return this.center.markRead(user.id, params.id);
  }
}
