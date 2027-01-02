import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { z } from 'zod';
import {
  AiDailyRequestsExhaustedResponse,
  AiQuotaExhaustedResponse,
  AiTokenBudgetExhaustedResponse,
  HttpErrorResponse,
  type ListStandupRunsQuery,
  ListStandupRunsQuerySchema,
  type ListStandupRunsResponse,
  ListStandupRunsResponseSchema,
  type ProjectKeyParams,
  ProjectKeyParamsSchema,
  RateLimitedResponse,
  type StandupRunParams,
  StandupRunParamsSchema,
  type StandupAnswer,
  StandupAnswerSchema,
  type StandupRunDetail,
  StandupRunDetailSchema,
  type StandupSummary,
  StandupSummarySchema,
  type SubmitStandupAnswerRequest,
  SubmitStandupAnswerRequestSchema,
  type StandupSettingsResponse,
  StandupSettingsResponseSchema,
  StandupVersionConflictResponseSchema,
  type UpdateStandupConfigRequest,
  UpdateStandupConfigRequestSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { StandupAnswersService } from './standup-answers.service.js';
import { StandupSummaryService } from './standup-summary.service.js';
import { StandupsService } from './standups.service.js';

const unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** HTTP adapter only (STACK §3.1): validation here, rules in StandupsService and AccessService. */
@Controller('workspaces/:slug')
@ApiBearerAuth()
export class StandupsController {
  constructor(
    private readonly standupsService: StandupsService,
    private readonly answersService: StandupAnswersService,
    private readonly summaryService: StandupSummaryService,
  ) {}

  @Get('projects/:key/standup')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Get the standup settings of a project',
    operationId: 'Standup_getSettings',
  })
  @ApiZodResponse(
    200,
    'The settings, `config: null` before the first save',
    StandupSettingsResponseSchema,
  )
  @ApiZodResponse(400, 'Invalid workspace slug or project key', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  getSettings(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StandupSettingsResponse> {
    return this.standupsService.getSettings(slug, key, user.id);
  }

  @Put('projects/:key/standup')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Create the standup settings of a project, or change what is sent of them',
    operationId: 'Standup_updateSettings',
  })
  @ApiZodResponse(200, 'The saved settings', StandupSettingsResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid settings, workspace slug or project key; a first save without all the fields; or the channel is not an active public channel of the project',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Standup settings change forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'A part holds neither an expected value nor the new one',
    StandupVersionConflictResponseSchema,
  )
  updateSettings(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Body({ schema: UpdateStandupConfigRequestSchema }) body: UpdateStandupConfigRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StandupSettingsResponse> {
    return this.standupsService.updateSettings(slug, key, body, user.id);
  }

  @Get('projects/:key/standup/runs')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'List the standup days of a project, newest first',
    operationId: 'Standup_listRuns',
  })
  @ApiZodResponse(200, 'One page of standup days', ListStandupRunsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug, project key or query', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
  listRuns(
    @Param({ schema: ProjectKeyParamsSchema }) { slug, key }: ProjectKeyParams,
    @Query({ schema: ListStandupRunsQuerySchema }) query: ListStandupRunsQuery,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<ListStandupRunsResponse> {
    return this.standupsService.listRuns(slug, key, query, user.id);
  }

  @Get('projects/:key/standup/runs/:localDate')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Get one standup day of a project', operationId: 'Standup_getRun' })
  @ApiZodResponse(200, 'The standup day and the answer of the caller', StandupRunDetailSchema)
  @ApiZodResponse(400, 'Invalid workspace slug, project key or date', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'Project or standup day not found', HttpErrorResponse)
  getRun(
    @Param({ schema: StandupRunParamsSchema }) { slug, key, localDate }: StandupRunParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StandupRunDetail> {
    return this.standupsService.getRun(slug, key, localDate, user.id);
  }

  @Put('projects/:key/standup/runs/:localDate/answer')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Answer a standup day, or rewrite the own answer',
    operationId: 'Standup_submitAnswer',
  })
  @ApiZodResponse(200, 'The stored answer', StandupAnswerSchema)
  @ApiZodResponse(
    400,
    'Invalid answers or path, a question that was not asked that day, or answers too long for one message',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(
    403,
    'Not a project member, or may not send to the standup channel',
    HttpErrorResponse,
  )
  @ApiZodResponse(404, 'Project or standup day not found', HttpErrorResponse)
  @ApiZodResponse(
    409,
    'The day takes no answers, or the own answer changed since `base`',
    HttpErrorResponse,
  )
  @ApiZodResponse(429, 'Too many messages', HttpErrorResponse)
  submitAnswer(
    @Param({ schema: StandupRunParamsSchema }) { slug, key, localDate }: StandupRunParams,
    @Body({ schema: SubmitStandupAnswerRequestSchema }) body: SubmitStandupAnswerRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StandupAnswer> {
    return this.answersService.submit(slug, key, localDate, body, user.id);
  }

  @Get('projects/:key/standup/runs/:localDate/summary')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Get the AI summary of a standup day',
    operationId: 'Standup_getSummary',
  })
  @ApiZodResponse(
    200,
    'The summary; `NONE` when there is none, and always for a caller who cannot read the standup channel',
    StandupSummarySchema,
  )
  @ApiZodResponse(400, 'Invalid workspace slug, project key or date', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'Project or standup day not found', HttpErrorResponse)
  getSummary(
    @Param({ schema: StandupRunParamsSchema }) { slug, key, localDate }: StandupRunParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StandupSummary> {
    return this.summaryService.getSummary(slug, key, localDate, user.id);
  }

  @Post('projects/:key/standup/runs/:localDate/summary')
  @HttpCode(202)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Summarize a standup day with AI, or join the summary that is being made',
    operationId: 'Standup_generateSummary',
  })
  @ApiZodResponse(202, 'The summary as it is now, usually `PENDING`', StandupSummarySchema)
  @ApiZodResponse(400, 'Invalid workspace slug, project key or date', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Only project members may ask for a summary', HttpErrorResponse)
  @ApiZodResponse(
    404,
    'Project or standup day not found, or the caller cannot read the standup channel',
    HttpErrorResponse,
  )
  @ApiZodResponse(
    409,
    'The day has no answers (`standup.summary_no_answers`), or its channel is archived (`standup.summary_unavailable`)',
    HttpErrorResponse,
  )
  @ApiZodResponse(
    429,
    'One of the limits of `POST /ai/requests`, with the same codes',
    z.union([
      RateLimitedResponse,
      AiQuotaExhaustedResponse,
      AiTokenBudgetExhaustedResponse,
      AiDailyRequestsExhaustedResponse,
    ]),
  )
  @ApiZodResponse(
    503,
    'The platform admin has switched the assistant off (`ai.disabled`), or its queue is unavailable (`service.unavailable`)',
    HttpErrorResponse,
  )
  generateSummary(
    @Param({ schema: StandupRunParamsSchema }) { slug, key, localDate }: StandupRunParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StandupSummary> {
    return this.summaryService.generate(slug, key, localDate, user.id);
  }
}
