import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { z } from 'zod';
import {
  AiDailyRequestsExhaustedResponse,
  AiQuotaExhaustedResponse,
  AiRequest,
  type AiRequestIdParams,
  AiRequestIdParamsSchema,
  AiTokenBudgetExhaustedResponse,
  type CreateAiRequest,
  CreateAiRequestSchema,
  HttpErrorResponse,
  RateLimitedResponse,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AiRequestsService } from './ai-requests.service.js';

const Unauthorized = HttpErrorResponse.pick({ statusCode: true, code: true, message: true });

/**
 * HTTP adapter only (STACK §3.1): validation here, rules in AiRequestsService. A request belongs
 * to its author alone: another user's request answers `404`, as if it did not exist (ADR-0002).
 */
@Controller('ai/requests')
@ApiBearerAuth()
export class AiRequestsController {
  constructor(private readonly aiRequestsService: AiRequestsService) {}

  @Post()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Ask the AI assistant: queue a request over a scope the caller may read',
    operationId: 'AiRequest_create',
  })
  @ApiZodResponse(
    201,
    'Request queued, or the one already stored for this clientRequestId',
    AiRequest,
  )
  @ApiZodResponse(
    400,
    'Invalid kind, scope, question or afterSeq, or a scope this kind does not take',
    ValidationErrorResponse,
  )
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(
    403,
    'The assistant is not available to this session, or the caller sees the project but may not read its content',
    HttpErrorResponse,
  )
  @ApiZodResponse(404, 'Scope not found, or not visible to the caller', HttpErrorResponse)
  @ApiZodResponse(
    429,
    'Over the per-user limit (`request.rate_limited`), the shared daily quota (`ai.quota_exhausted`), the daily token budget of the caller (`ai.token_budget_exhausted`) or of the workspace (`ai.workspace_token_budget_exhausted`), or the daily number of requests of the caller (`ai.daily_requests_exhausted`) or of the workspace (`ai.workspace_daily_requests_exhausted`); `Retry-After` and `retryAfterMs` say when to retry',
    z.union([
      RateLimitedResponse,
      AiQuotaExhaustedResponse,
      AiTokenBudgetExhaustedResponse,
      AiDailyRequestsExhaustedResponse,
    ]),
  )
  @ApiZodResponse(
    503,
    'The platform admin has switched the assistant off (`ai.disabled`), or its queue is unavailable (`service.unavailable`); nothing says when to retry',
    HttpErrorResponse,
  )
  createRequest(
    @Body({ schema: CreateAiRequestSchema }) body: CreateAiRequest,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<AiRequest> {
    return this.aiRequestsService.createRequest(body, user.id);
  }

  @Get(':requestId')
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Get an AI request of the caller with its status and result',
    operationId: 'AiRequest_get',
  })
  @ApiZodResponse(200, 'The request', AiRequest)
  @ApiZodResponse(400, 'Invalid request id', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(404, 'Request not found', HttpErrorResponse)
  getRequest(
    @Param({ schema: AiRequestIdParamsSchema }) { requestId }: AiRequestIdParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<AiRequest> {
    return this.aiRequestsService.getRequest(requestId, user.id);
  }

  @Post(':requestId/cancel')
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Cancel a queued or running AI request of the caller',
    operationId: 'AiRequest_cancel',
  })
  @ApiZodResponse(200, 'The request, now CANCELLED', AiRequest)
  @ApiZodResponse(400, 'Invalid request id', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', Unauthorized)
  @ApiZodResponse(404, 'Request not found', HttpErrorResponse)
  @ApiZodResponse(409, 'The request has already finished', HttpErrorResponse)
  cancelRequest(
    @Param({ schema: AiRequestIdParamsSchema }) { requestId }: AiRequestIdParams,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<AiRequest> {
    return this.aiRequestsService.cancelRequest(requestId, user.id);
  }
}
