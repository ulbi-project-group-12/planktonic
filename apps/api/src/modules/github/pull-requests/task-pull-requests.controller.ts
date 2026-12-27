import { Body, Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { z } from 'zod';
import {
  HttpErrorResponse,
  type LinkTaskPullRequestRequest,
  LinkTaskPullRequestRequestSchema,
  type ListTaskPullRequestsResponse,
  ListTaskPullRequestsResponseSchema,
  RateLimitedResponse,
  type TaskKeyParams,
  TaskKeyParamsSchema,
  type TaskPullRequestParams,
  TaskPullRequestParamsSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../../auth/auth.request.js';
import { CurrentUser } from '../../auth/decorators/current-user.decorator.js';
import { TaskPullRequestsService } from './task-pull-requests.service.js';

const UNAUTHORIZED = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** HTTP adapter of the pull requests of a task (UL-333, UL-334); rules live in TaskPullRequestsService. */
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

  @Put()
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Link a pull request to a task by its address',
    description:
      'Only a pull request of the repository connected to the project. One that is not known yet is asked from GitHub. The link never moves the task by itself. A repeated call changes nothing.',
    operationId: 'TaskPullRequests_link',
  })
  @ApiResponse({ status: 204, description: 'Linked' })
  @ApiZodResponse(
    400,
    'Invalid body or route params, not the address of a pull request (`github.pull_request_url_invalid`), or one of another repository (`github.pull_request_other_repo`)',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(401, 'Authentication required', UNAUTHORIZED)
  @ApiZodResponse(403, 'Task update forbidden', HttpErrorResponse)
  @ApiZodResponse(
    404,
    'Project or task not found, or GitHub has no such pull request (`github.pull_request_not_found`)',
    HttpErrorResponse,
  )
  @ApiZodResponse(
    409,
    'No repository is connected, or the caller may not see it (`github.not_connected`); another one was connected meanwhile (`github.repo_changed`)',
    HttpErrorResponse,
  )
  @ApiZodResponse(429, 'Too many links in a minute', RateLimitedResponse)
  @ApiZodResponse(502, 'GitHub did not answer as expected', HttpErrorResponse)
  @ApiZodResponse(503, 'The GitHub integration is not configured', HttpErrorResponse)
  link(
    @Param({ schema: TaskKeyParamsSchema }) { slug, key, taskKey }: TaskKeyParams,
    @Body({ schema: LinkTaskPullRequestRequestSchema }) { url }: LinkTaskPullRequestRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.service.link(url, slug, key, taskKey, user.id);
  }

  @Delete(':pullRequestId')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Take back a link made by hand',
    description:
      'The pull request stays on the task while its own text names it. A link that is not there, or was never made by hand, is not an error and stays as it is.',
    operationId: 'TaskPullRequests_unlink',
  })
  @ApiResponse({ status: 204, description: 'No longer linked by hand' })
  @ApiZodResponse(400, 'Invalid route params', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', UNAUTHORIZED)
  @ApiZodResponse(403, 'Task update forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or task not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'No repository is connected, or the caller may not see it (`github.not_connected`); another one was connected meanwhile (`github.repo_changed`)',
    HttpErrorResponse,
  )
  unlink(
    @Param({ schema: TaskPullRequestParamsSchema })
    { slug, key, taskKey, pullRequestId }: TaskPullRequestParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.service.unlink(pullRequestId, slug, key, taskKey, user.id);
  }
}
