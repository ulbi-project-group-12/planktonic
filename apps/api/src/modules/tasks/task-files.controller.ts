import { Body, Controller, Delete, HttpCode, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { z } from 'zod';
import {
  type AttachTaskFileRequest,
  AttachTaskFileRequestSchema,
  HttpErrorResponse,
  type TaskFile,
  type TaskFileParams,
  TaskFileParamsSchema,
  TaskFileSchema,
  type TaskKeyParams,
  TaskKeyParamsSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { TaskFilesService } from './task-files.service.js';

const unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** HTTP adapter of the task files (UL-286); the files themselves come with the task GET. */
@Controller('workspaces/:slug/projects/:key/tasks/:taskKey/files')
@ApiBearerAuth()
export class TaskFilesController {
  constructor(private readonly taskFilesService: TaskFilesService) {}

  @Post()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Attach an uploaded file to a task',
    operationId: 'TaskFiles_attach',
  })
  @ApiZodResponse(201, 'The attached file', TaskFileSchema)
  @ApiZodResponse(
    400,
    'The file cannot be attached (`task.attachment_invalid`) or the route params failed validation',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Task update forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or task not found', HttpErrorResponse)
  attach(
    @Param({ schema: TaskKeyParamsSchema }) { slug, key, taskKey }: TaskKeyParams,
    @Body({ schema: AttachTaskFileRequestSchema }) { fileId }: AttachTaskFileRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<TaskFile> {
    return this.taskFilesService.attach(slug, key, taskKey, fileId, user.id);
  }

  @Delete(':fileId')
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Detach a file from a task',
    operationId: 'TaskFiles_detach',
  })
  @ApiResponse({ status: 204, description: 'File detached' })
  @ApiZodResponse(400, 'Invalid route params', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Task update forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project, task or attached file not found', HttpErrorResponse)
  detach(
    @Param({ schema: TaskFileParamsSchema })
    { slug, key, taskKey, fileId }: TaskFileParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.taskFilesService.detach(slug, key, taskKey, fileId, user.id);
  }
}
