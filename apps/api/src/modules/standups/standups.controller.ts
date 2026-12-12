import { Body, Controller, Get, Param, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type ListStandupRunsQuery,
  ListStandupRunsQuerySchema,
  type ListStandupRunsResponse,
  ListStandupRunsResponseSchema,
  type ProjectKeyParams,
  ProjectKeyParamsSchema,
  type StandupRun,
  type StandupRunParams,
  StandupRunParamsSchema,
  StandupRunSchema,
  type StandupSettingsResponse,
  StandupSettingsResponseSchema,
  type UpdateStandupConfigRequest,
  UpdateStandupConfigRequestSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { StandupsService } from './standups.service.js';

const unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/** HTTP adapter only (STACK §3.1): validation here, rules in StandupsService and AccessService. */
@Controller('workspaces/:slug')
@ApiBearerAuth()
export class StandupsController {
  constructor(private readonly standupsService: StandupsService) {}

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
    summary: 'Create or replace the standup settings of a project',
    operationId: 'Standup_updateSettings',
  })
  @ApiZodResponse(200, 'The saved settings', StandupSettingsResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid settings, workspace slug or project key; or the channel is not an active public channel of the project',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(403, 'Standup settings change forbidden', HttpErrorResponse)
  @ApiZodResponse(404, 'Project not found', HttpErrorResponse)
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
  @ApiZodResponse(200, 'The standup day', StandupRunSchema)
  @ApiZodResponse(400, 'Invalid workspace slug, project key or date', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorized)
  @ApiZodResponse(404, 'Project or standup day not found', HttpErrorResponse)
  getRun(
    @Param({ schema: StandupRunParamsSchema }) { slug, key, localDate }: StandupRunParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<StandupRun> {
    return this.standupsService.getRun(slug, key, localDate, user.id);
  }
}
