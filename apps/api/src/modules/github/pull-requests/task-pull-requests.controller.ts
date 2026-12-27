import { Controller, Get, Param } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type ListTaskPullRequestsResponse,
  ListTaskPullRequestsResponseSchema,
  type TaskKeyParams,
  TaskKeyParamsSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../../auth/auth.request.js';
import { CurrentUser } from '../../auth/decorators/current-user.decorator.js';
import { TaskPullRequestsService } from './task-pull-requests.service.js';

const UNAUTHORIZED = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** HTTP adapter of the pull requests of a task (UL-333); rules live in TaskPullRequestsService. */
@Controller('workspaces/:slug/projects/:key/tasks/:taskKey/pull-requests')
@ApiBearerAuth()
export class TaskPullRequestsController {
  constructor(private readonly service: TaskPullRequestsService) {}

  @Get()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List the pull requests linked to a task',
    description:
      'By number. Empty when nothing is linked, when no repository is connected, and for a reader of the task who may not see the repository: the answer does not tell these apart.',
    operationId: 'TaskPullRequests_list',
  })
  @ApiZodResponse(200, 'The linked pull requests', ListTaskPullRequestsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug, project key or task key', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', UNAUTHORIZED)
  @ApiZodResponse(403, 'Task read forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or task not found', HttpErrorResponse)
  list(
    @Param({ schema: TaskKeyParamsSchema }) { slug, key, taskKey }: TaskKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListTaskPullRequestsResponse> {
    return this.service.list(slug, key, taskKey, user.id);
  }
}
