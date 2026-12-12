import { Controller, Delete, Get, HttpCode, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type ListTaskLinkedMessagesResponse,
  ListTaskLinkedMessagesResponseSchema,
  type TaskKeyParams,
  TaskKeyParamsSchema,
  type TaskLinkedMessage,
  type TaskLinkedMessageParams,
  TaskLinkedMessageParamsSchema,
  TaskLinkedMessageSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { TaskMessageLinksService } from './task-message-links.service.js';

const UNAUTHORIZED = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** HTTP adapter of the task ↔ message links (UL-287); rules live in TaskMessageLinksService. */
@Controller('workspaces/:slug/projects/:key/tasks/:taskKey/linked-messages')
@ApiBearerAuth()
export class TaskLinkedMessagesController {
  constructor(private readonly service: TaskMessageLinksService) {}

  @Get()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List the messages linked to a task that the user may read',
    operationId: 'TaskLinkedMessages_list',
  })
  @ApiZodResponse(200, 'Readable linked messages', ListTaskLinkedMessagesResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug, project key or task key', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', UNAUTHORIZED)
  @ApiZodResponse(403, 'Task read forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or task not found', HttpErrorResponse)
  list(
    @Param({ schema: TaskKeyParamsSchema }) { slug, key, taskKey }: TaskKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListTaskLinkedMessagesResponse> {
    return this.service.list(slug, key, taskKey, user.id);
  }

  @Put(':messageId')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Link a message to a task (idempotent)',
    operationId: 'TaskLinkedMessages_link',
  })
  @ApiZodResponse(200, 'The linked message', TaskLinkedMessageSchema)
  @ApiZodResponse(
    400,
    'Invalid workspace slug, project key, task key or message id',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', UNAUTHORIZED)
  @ApiZodResponse(403, 'Task editing or reading the message forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or task not found', HttpErrorResponse)
  link(
    @Param({ schema: TaskLinkedMessageParamsSchema })
    { slug, key, taskKey, messageId }: TaskLinkedMessageParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<TaskLinkedMessage> {
    return this.service.link(slug, key, taskKey, messageId, user.id);
  }

  @Delete(':messageId')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Unlink a message from a task',
    operationId: 'TaskLinkedMessages_unlink',
  })
  @ApiResponse({ status: 204, description: 'The message is not linked to the task' })
  @ApiZodResponse(
    400,
    'Invalid workspace slug, project key, task key or message id',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', UNAUTHORIZED)
  @ApiZodResponse(403, 'Task editing forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project, task or message not found', HttpErrorResponse)
  unlink(
    @Param({ schema: TaskLinkedMessageParamsSchema })
    { slug, key, taskKey, messageId }: TaskLinkedMessageParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.service.unlink(slug, key, taskKey, messageId, user.id);
  }
}
