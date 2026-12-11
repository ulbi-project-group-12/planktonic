import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type ListTaskEventsQuery,
  ListTaskEventsQuerySchema,
  type ListTaskEventsResponse,
  ListTaskEventsResponseSchema,
  type TaskKeyParams,
  TaskKeyParamsSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { TaskEventsService } from './task-events.service.js';

/** HTTP adapter of a task's history (UL-282); the rules live in TaskEventsService. */
@Controller('workspaces/:slug')
@ApiBearerAuth()
export class TaskEventsController {
  constructor(private readonly taskEvents: TaskEventsService) {}

  @Get('projects/:key/tasks/:taskKey/events')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List the change history of a task, newest first',
    operationId: 'Task_listEvents',
  })
  @ApiZodResponse(200, 'One page of task events', ListTaskEventsResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid workspace slug, project key, task key or page query',
    ValidationErrorResponse,
  )
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Task read forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or task not found', HttpErrorResponse)
  listEvents(
    @Param({ schema: TaskKeyParamsSchema }) { slug, key, taskKey }: TaskKeyParams,
    @Query({ schema: ListTaskEventsQuerySchema }) query: ListTaskEventsQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListTaskEventsResponse> {
    return this.taskEvents.listEvents(slug, key, taskKey, query, user.id);
  }
}
