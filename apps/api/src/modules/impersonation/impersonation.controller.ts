import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type ExchangeImpersonationRequest,
  ExchangeImpersonationRequestSchema,
  type ExchangeImpersonationResponse,
  ExchangeImpersonationResponseSchema,
  HttpErrorResponse,
  type ImpersonationStatusResponse,
  ImpersonationStatusResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ActorContext, type ImpersonationActor } from '../../core/access/actor-context.js';
import { apiError } from '../../core/errors/api-error.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import { Public } from '../auth/decorators/public.decorator.js';
import { ImpersonationService } from './impersonation.service.js';

const unauthorizedResponse = z.object({
  statusCode: z.literal(401),
  message: z.string(),
  error: z.literal('Unauthorized'),
});

const EndedResponseSchema = z.object({ ended: z.literal(true) });

/** The impersonation session in the request, or 404 for an ordinary one. */
function currentImpersonation(): ImpersonationActor {
  const impersonation = ActorContext.impersonation();
  if (!impersonation) throw apiError(404, 'impersonation.not_found');
  return impersonation;
}

/** Support sign-in as a user, the impersonation session's side (UL-550, ADR-0007 §7). */
@Controller('auth/impersonation')
export class ImpersonationController {
  constructor(private readonly impersonations: ImpersonationService) {}

  /**
   * The ticket travels in the body, never in a URL (it would reach access logs and Referer); it is
   * 256 random bits, spent once and valid a minute, so it needs no rate limit of its own.
   */
  @Post('exchange')
  @Public()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Exchange a handoff ticket for the impersonation access token',
    operationId: 'Auth_exchangeImpersonation',
  })
  @ApiZodResponse(
    200,
    'The access token; no refresh token exists',
    ExchangeImpersonationResponseSchema,
  )
  @ApiZodResponse(400, 'Invalid request', ValidationErrorResponse)
  @ApiZodResponse(403, 'Unknown, used or expired ticket', HttpErrorResponse)
  @ApiZodResponse(404, 'Impersonation is switched off', HttpErrorResponse)
  exchange(
    @Body({ schema: ExchangeImpersonationRequestSchema }) body: ExchangeImpersonationRequest,
  ): Promise<ExchangeImpersonationResponse> {
    return this.impersonations.exchange(body.handoff);
  }

  @Get()
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'The current impersonation session',
    operationId: 'Auth_impersonation',
  })
  @ApiZodResponse(
    200,
    'Who signed in as whom, why and until when',
    ImpersonationStatusResponseSchema,
  )
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(404, 'Not an impersonation session', HttpErrorResponse)
  status(): Promise<ImpersonationStatusResponse> {
    return this.impersonations.status(currentImpersonation());
  }

  @Post('stop')
  @RequireAccess({ kind: 'authenticated' })
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'End the current impersonation session',
    operationId: 'Auth_stopImpersonation',
  })
  @ApiZodResponse(200, 'Ended', EndedResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(404, 'Not an impersonation session', HttpErrorResponse)
  async stop(): Promise<{ ended: true }> {
    await this.impersonations.stopSelf(currentImpersonation());
    return { ended: true };
  }
}
