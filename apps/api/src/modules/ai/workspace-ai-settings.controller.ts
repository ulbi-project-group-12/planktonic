import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  RateLimitedResponse,
  type UpdateWorkspaceAiSettingsRequest,
  UpdateWorkspaceAiSettingsRequestSchema,
  ValidationErrorResponse,
  type WorkspaceAiSettingsResponse,
  WorkspaceAiSettingsResponseSchema,
  type WorkspaceAiSettingsTestResponse,
  WorkspaceAiSettingsTestResponseSchema,
  type WorkspaceSlugParams,
  WorkspaceSlugParamsSchema,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.guard.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { type ReauthHttpRequest, requestFacts } from '../auth/reauth/reauth.controller.js';
import { WorkspaceAiSettingsService } from './workspace-ai-settings.service.js';

const Unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

const IN_USE =
  'While `enabled`, this provider answers the AI requests of the workspace, and the shared one of the server never does. The search index still uses the shared embedding model.';

/** The own AI provider of a workspace (UL-537), for its owner and admins. */
@Controller('workspaces/:slug/ai-settings')
@ApiBearerAuth()
export class WorkspaceAiSettingsController {
  constructor(private readonly aiSettings: WorkspaceAiSettingsService) {}

  @Get()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Get the own AI provider of a workspace, without its access key',
    description: IN_USE,
    operationId: 'WorkspaceAiSettings_get',
  })
  @ApiZodResponse(200, 'AI settings', WorkspaceAiSettingsResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(403, 'Not an owner or admin of the workspace', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  get(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<WorkspaceAiSettingsResponse> {
    return this.aiSettings.get(slug, user.id);
  }

  @Put()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Save the own AI provider of a workspace',
    description: `${IN_USE} Without \`apiKey\` the stored key stays, for the same \`baseUrl\` only.`,
    operationId: 'WorkspaceAiSettings_save',
  })
  @ApiZodResponse(200, 'Saved AI settings', WorkspaceAiSettingsResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid field, an address that is not allowed (`ai.provider_url_not_allowed`), or a key that has to be entered (`validation.required`, `ai.provider_key_required`)',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(403, 'Not an owner or admin of the workspace', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  @ApiZodResponse(409, 'Other settings were stored since `base`', HttpErrorResponse)
  @ApiZodResponse(503, 'This server takes no provider of a workspace', HttpErrorResponse)
  save(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @Body({ schema: UpdateWorkspaceAiSettingsRequestSchema })
    body: UpdateWorkspaceAiSettingsRequest,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: ReauthHttpRequest,
  ): Promise<WorkspaceAiSettingsResponse> {
    const caller = { userId: user.id, sessionId, request: requestFacts(request) };
    return this.aiSettings.save(slug, caller, body);
  }

  @Post('test')
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @RateLimit('ai.provider_check')
  @ApiOperation({
    summary: 'Check the connection to the own AI provider of a workspace',
    description:
      'Sends one small request without any data of the workspace to the stored provider, switched on or not, and waits at most 15 seconds for its outcome. `error` is `null` when it works. Checks of one workspace at the same time share one request.',
    operationId: 'WorkspaceAiSettings_test',
  })
  @ApiZodResponse(200, 'Outcome of the check', WorkspaceAiSettingsTestResponseSchema)
  @ApiZodResponse(400, 'Invalid workspace slug', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(403, 'Not an owner or admin of the workspace', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  @ApiZodResponse(409, 'No provider is stored', HttpErrorResponse)
  @ApiZodResponse(429, 'Too many checks', RateLimitedResponse)
  @ApiZodResponse(
    503,
    'This server takes no provider of a workspace, the AI is switched off, or the check could not be started',
    HttpErrorResponse,
  )
  test(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: ReauthHttpRequest,
  ): Promise<WorkspaceAiSettingsTestResponse> {
    const caller = { userId: user.id, sessionId, request: requestFacts(request) };
    return this.aiSettings.test(slug, caller);
  }

  @Delete()
  @HttpCode(204)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Remove the own AI provider of a workspace and its access key',
    operationId: 'WorkspaceAiSettings_remove',
  })
  @ApiNoContentResponse({ description: 'Removed, or there was none' })
  @ApiZodResponse(400, 'Invalid workspace slug', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(403, 'Not an owner or admin of the workspace', HttpErrorResponse)
  @ApiZodResponse(404, 'Workspace not found', HttpErrorResponse)
  remove(
    @Param({ schema: WorkspaceSlugParamsSchema }) { slug }: WorkspaceSlugParams,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: ReauthHttpRequest,
  ): Promise<void> {
    const caller = { userId: user.id, sessionId, request: requestFacts(request) };
    return this.aiSettings.remove(slug, caller);
  }
}
