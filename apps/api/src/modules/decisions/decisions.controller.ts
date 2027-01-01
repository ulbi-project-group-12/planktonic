import { Body, Controller, Delete, Get, Param, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type CreateDecisionRequest,
  CreateDecisionRequestSchema,
  type DecisionIdParams,
  DecisionIdParamsSchema,
  type DecisionResponse,
  DecisionResponseSchema,
  type DecisionTaskParams,
  DecisionTaskParamsSchema,
  HttpErrorResponse,
  type ListDecisionsResponse,
  ListDecisionsResponseSchema,
  type ListTaskDecisionsResponse,
  ListTaskDecisionsResponseSchema,
  type ProjectKeyParams,
  ProjectKeyParamsSchema,
  type SupersedeDecisionRequest,
  SupersedeDecisionRequestSchema,
  type TaskKeyParams,
  TaskKeyParamsSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { DecisionsService } from './decisions.service.js';

const Unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** HTTP adapter only (STACK §3.1): validation here, rules in DecisionsService and AccessService. */
@Controller('workspaces/:slug')
@ApiBearerAuth()
export class DecisionsController {
  constructor(private readonly decisionsService: DecisionsService) {}

  @Post('projects/:key/decisions')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Save a message or a thread as a decision of the project',
    operationId: 'Decision_create',
  })
  @ApiZodResponse(
    201,
    'Decision saved, or the one already stored for this clientRequestId',
    DecisionResponseSchema,
  )
  @ApiZodResponse(
    400,
    'Invalid decision fields, workspace slug or project key',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(403, 'Saving decisions or this source is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'clientRequestId was already used to save a decision with other content',
    HttpErrorResponse,
  )
  createDecision(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Body({ schema: CreateDecisionRequestSchema }) body: CreateDecisionRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DecisionResponse> {
    return this.decisionsService.createDecision(slug, key, body, user.id);
  }

  @Get('projects/:key/decisions')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'List the decisions of a project', operationId: 'Decision_list' })
  @ApiZodResponse(200, 'Decisions, newest first', ListDecisionsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(403, 'Decision list forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  listDecisions(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListDecisionsResponse> {
    return this.decisionsService.listDecisions(slug, key, user.id);
  }

  @Get('projects/:key/decisions/:decisionId')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Get a decision by its id', operationId: 'Decision_getById' })
  @ApiZodResponse(200, 'The decision', DecisionResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid workspace slug, project key or decision id',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(403, 'Decision read forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or decision not found', HttpErrorResponse)
  getDecision(
    @Param({ schema: DecisionIdParamsSchema }) { slug, key, decisionId }: DecisionIdParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DecisionResponse> {
    return this.decisionsService.getDecision(slug, key, decisionId, user.id);
  }

  @Post('projects/:key/decisions/:decisionId/supersede')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Replace a decision with a new one and explain why',
    operationId: 'Decision_supersede',
  })
  @ApiZodResponse(201, 'The new decision', DecisionResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid decision fields, reason, workspace slug, project key or decision id',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(403, 'Saving decisions is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or decision not found', HttpErrorResponse)
  @ApiZodResponse(409, 'The decision has already been replaced', HttpErrorResponse)
  supersedeDecision(
    @Param({ schema: DecisionIdParamsSchema }) { slug, key, decisionId }: DecisionIdParams,
    @Body({ schema: SupersedeDecisionRequestSchema }) body: SupersedeDecisionRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DecisionResponse> {
    return this.decisionsService.supersedeDecision(slug, key, decisionId, body, user.id);
  }

  @Put('projects/:key/decisions/:decisionId/tasks/:taskKey')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Link a task of the project to a decision',
    operationId: 'Decision_linkTask',
  })
  @ApiZodResponse(200, 'The decision with its tasks', DecisionResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid workspace slug, project key, decision id or task key',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(403, 'Changing decisions or reading tasks is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project, decision or task not found', HttpErrorResponse)
  @ApiZodResponse(409, 'The decision is linked to as many tasks as it can be', HttpErrorResponse)
  linkTask(
    @Param({ schema: DecisionTaskParamsSchema })
    { slug, key, decisionId, taskKey }: DecisionTaskParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DecisionResponse> {
    return this.decisionsService.linkTask(slug, key, decisionId, taskKey, user.id);
  }

  @Delete('projects/:key/decisions/:decisionId/tasks/:taskKey')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Unlink a task from a decision',
    operationId: 'Decision_unlinkTask',
  })
  @ApiZodResponse(200, 'The decision with its tasks', DecisionResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid workspace slug, project key, decision id or task key',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(403, 'Changing decisions or reading tasks is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project, decision or task not found', HttpErrorResponse)
  unlinkTask(
    @Param({ schema: DecisionTaskParamsSchema })
    { slug, key, decisionId, taskKey }: DecisionTaskParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<DecisionResponse> {
    return this.decisionsService.unlinkTask(slug, key, decisionId, taskKey, user.id);
  }

  @Get('projects/:key/tasks/:taskKey/decisions')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List the decisions linked to a task',
    operationId: 'Task_listDecisions',
  })
  @ApiZodResponse(200, 'Decisions, newest first', ListTaskDecisionsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug, project key or task key', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(403, 'Reading tasks or decisions is forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project or task not found', HttpErrorResponse)
  listTaskDecisions(
    @Param({ schema: TaskKeyParamsSchema }) { slug, key, taskKey }: TaskKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListTaskDecisionsResponse> {
    return this.decisionsService.listTaskDecisions(slug, key, taskKey, user.id);
  }
}
