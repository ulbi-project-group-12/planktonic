import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type NotificationLevelResponse,
  NotificationLevelResponseSchema,
  type ProjectKeyParams,
  ProjectKeyParamsSchema,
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

/**
 * The current user's notification level of a project (UL-349): it applies to the project's
 * channels that have none of their own. No route names another user.
 */
@Controller('workspaces/:slug/projects/:key/notification-level')
@RequireAccess({ kind: 'authenticated' })
@ApiBearerAuth()
export class ProjectNotificationLevelController {
  constructor(private readonly levels: NotificationLevelService) {}

  @Get()
  @ApiOperation({
    summary: 'Read the notification level of a project for the current user',
    operationId: 'ProjectNotificationLevel_get',
  })
  @ApiZodResponse(
    200,
    'The level; `source` is `DEFAULT` when the user set none',
    NotificationLevelResponseSchema,
  )
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  get(
    @Param({ schema: ProjectKeyParamsSchema }) project: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<NotificationLevelResponse> {
    return this.levels.getForProject(user.id, project);
  }

  @Put()
  @ApiOperation({
    summary: 'Set the notification level of a project for the current user',
    description:
      'Applies to the messages of the project channels that have no level of their own. ' +
      'Notifications addressed to the person (a task, a review, a standup) do not follow it.',
    operationId: 'ProjectNotificationLevel_set',
  })
  @ApiZodResponse(200, 'The stored level', NotificationLevelResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug, project key or level', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  set(
    @Param({ schema: ProjectKeyParamsSchema }) project: ProjectKeyParams,
    @Body({ schema: SetNotificationLevelRequestSchema }) body: SetNotificationLevelRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<NotificationLevelResponse> {
    return this.levels.setForProject(user.id, project, body);
  }

  /** Idempotent: a project without a level also answers `204`. */
  @Delete()
  @HttpCode(204)
  @ApiOperation({
    summary: 'Remove the notification level of a project for the current user',
    operationId: 'ProjectNotificationLevel_reset',
  })
  @ApiNoContentResponse({ description: 'The project is at the default level' })
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  async reset(
    @Param({ schema: ProjectKeyParamsSchema }) project: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    await this.levels.resetForProject(user.id, project);
  }
}
