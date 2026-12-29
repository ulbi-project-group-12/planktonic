import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { z } from 'zod';
import {
  type BoardResponse,
  BoardResponseSchema,
  type CreateTaskRequest,
  CreateTaskRequestSchema,
  HttpErrorResponse,
  type ListBoardColumnsResponse,
  ListBoardColumnsResponseSchema,
  type ListTaskAssigneesResponse,
  ListTaskAssigneesResponseSchema,
  type ListMyTasksResponse,
  ListMyTasksResponseSchema,
  type ListTasksResponse,
  ListTasksResponseSchema,
  type MoveTaskRequest,
  MoveTaskRequestSchema,
  type MoveTaskResponse,
  MoveTaskResponseSchema,
  type ProjectKeyParams,
  ProjectKeyParamsSchema,
  type TaskKeyParams,
  TaskKeyParamsSchema,
  TaskKeyUsedResponseSchema,
  type TaskMentionsQuery,
  TaskMentionsQuerySchema,
  type TaskMentionsResponse,
  TaskMentionsResponseSchema,
  type TaskResponse,
  TaskResponseSchema,
  TaskVersionConflictResponseSchema,
  type UpdateTaskRequest,
  UpdateTaskRequestSchema,
  ValidationErrorResponse,
  type WorkspaceSlugParams,
  WorkspaceSlugParamsSchema,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { TasksService } from './tasks.service.js';

/** HTTP adapter only (STACK §3.1): validation here, rules in TasksService and AccessService. */
@Controller('workspaces/:slug')
@ApiBearerAuth()
export class TasksController {
  constructor(private readonly tasksService: TasksService) {}

  @Post('projects/:key/tasks')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Create a task in a project', operationId: 'Task_create' })
  @ApiZodResponse(
    201,
    'Task created, or the one already created for this clientRequestId',
    TaskResponseSchema,
  )
  @ApiZodResponse(
    400,
    'Invalid task fields, workspace slug or project key, or an assignee outside the project',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Task creation forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'clientRequestId was already used: for other content, or for a task its author cannot read',
    TaskKeyUsedResponseSchema,
  )
  createTask(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Body({ schema: CreateTaskRequestSchema }) body: CreateTaskRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<TaskResponse> {
    return this.tasksService.createTask(slug, key, body, user.id);
  }

  // Declared before `tasks/:taskKey`: `mentions` must not be read as a task key.
  @Get('projects/:key/tasks/mentions')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Key, title and status of the tasks among the given keys (task mentions)',
    operationId: 'Task_mentions',
  })
  @ApiZodResponse(
    200,
    'The tasks found and readable among the keys; missing and hidden ones are absent',
    TaskMentionsResponseSchema,
  )
  @ApiZodResponse(400, 'Invalid workspace slug, project key or task keys', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  listMentions(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Query({ schema: TaskMentionsQuerySchema }) { keys }: TaskMentionsQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<TaskMentionsResponse> {
    return this.tasksService.listMentions(slug, key, keys, user.id);
  }

  @Patch('projects/:key/tasks/:taskKey')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Update mutable fields of a task', operationId: 'Task_update' })
  @ApiZodResponse(200, 'The updated or unchanged task', TaskResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid task fields, workspace slug, project key or task key, or a column of another project',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Task update forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or task not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'The task has been changed by someone else',
    TaskVersionConflictResponseSchema,
  )
  updateTask(
    @Param({ schema: TaskKeyParamsSchema }) { slug, key, taskKey }: TaskKeyParams,
    @Body({ schema: UpdateTaskRequestSchema }) body: UpdateTaskRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<TaskResponse> {
    return this.tasksService.updateTask(slug, key, taskKey, body, user.id);
  }

  // A move relocates a card instead of creating one: the answer is 200, not the POST default.
  @Post('projects/:key/tasks/:taskKey/move')
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Move a task on the board to the slot between the given neighbours',
    description:
      'The server computes the position key itself; a stale version gets a 409 and changes nothing.',
    operationId: 'Task_move',
  })
  @ApiZodResponse(200, 'The moved task with its computed position', MoveTaskResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid fields or path params, a column of another project, or a slot that does not exist',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Task move forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or task not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'The task has been changed by someone else',
    TaskVersionConflictResponseSchema,
  )
  moveTask(
    @Param({ schema: TaskKeyParamsSchema }) { slug, key, taskKey }: TaskKeyParams,
    @Body({ schema: MoveTaskRequestSchema }) body: MoveTaskRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<MoveTaskResponse> {
    return this.tasksService.moveTask(slug, key, taskKey, body, user.id);
  }

  @Get('projects/:key/tasks/:taskKey')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Get a task by its project key', operationId: 'Task_getByKey' })
  @ApiZodResponse(200, 'The task', TaskResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug, project key or task key', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Task read forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or task not found', HttpErrorResponse)
  getTask(
    @Param({ schema: TaskKeyParamsSchema }) { slug, key, taskKey }: TaskKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<TaskResponse> {
    return this.tasksService.getTask(slug, key, taskKey, user.id);
  }

  @Get('projects/:key/columns')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List the board columns a task of the project can be in',
    operationId: 'BoardColumn_list',
  })
  @ApiZodResponse(200, 'Board columns', ListBoardColumnsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Column list forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  listColumns(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListBoardColumnsResponse> {
    return this.tasksService.listColumns(slug, key, user.id);
  }

  @Get('projects/:key/board')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'The board of a project: columns and their tasks in board order',
    operationId: 'Board_get',
  })
  @ApiZodResponse(200, 'The board', BoardResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Board read forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  getBoard(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<BoardResponse> {
    return this.tasksService.getBoard(slug, key, user.id);
  }

  @Get('my-tasks')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: "The caller's open tasks across the projects of the workspace («My work»)",
    operationId: 'Task_listMine',
  })
  @ApiZodResponse(
    200,
    'The open assigned tasks, ordered by project key and number',
    ListMyTasksResponseSchema,
  )
  @ApiZodResponse(400, 'Invalid workspace slug', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  listMyTasks(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListMyTasksResponse> {
    return this.tasksService.listMyTasks(slug, user.id);
  }

  @Get('projects/:key/tasks')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'List the tasks of a project', operationId: 'Task_list' })
  @ApiZodResponse(200, 'Tasks', ListTasksResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Task list forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  listTasks(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListTasksResponse> {
    return this.tasksService.listTasks(slug, key, user.id);
  }

  @Get('projects/:key/assignees')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List the people a task of the project may be assigned to',
    description: 'Active project members, ordered by name.',
    operationId: 'Task_listAssignees',
  })
  @ApiZodResponse(200, 'Assignable members', ListTaskAssigneesResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(403, 'Task read forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  listAssignees(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListTaskAssigneesResponse> {
    return this.tasksService.listAssignees(slug, key, user.id);
  }
}
