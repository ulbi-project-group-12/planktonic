import { Body, Controller, Delete, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type ImpersonationIdParams,
  ImpersonationIdParamsSchema,
  type StartImpersonationRequest,
  StartImpersonationRequestSchema,
  type StartImpersonationResponse,
  StartImpersonationResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import { type AdminHttpRequest, adminRequestFacts } from '../admin/admin-request.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { ImpersonationService } from './impersonation.service.js';

const unauthorizedResponse = z.object({
  statusCode: z.literal(401),
  message: z.string(),
  error: z.literal('Unauthorized'),
});

const EndedResponseSchema = z.object({ ended: z.literal(true) });

/** Support sign-in as a user, the admin side (UL-550, ADR-0007 §7): Admin Mode required. */
@Controller('admin/impersonations')
@RequireAccess({ kind: 'platform', permission: 'platform.impersonate' })
@ApiBearerAuth()
export class AdminImpersonationsController {
  constructor(private readonly impersonations: ImpersonationService) {}

  @Post()
  @HttpCode(201)
  @ApiOperation({
    summary: 'Sign in as a user for support, read-only (returns a one-time handoff ticket)',
    operationId: 'Admin_startImpersonation',
  })
  @ApiZodResponse(
    201,
    'Started; exchange the ticket for the access token',
    StartImpersonationResponseSchema,
  )
  @ApiZodResponse(400, 'Invalid request', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(
    403,
    'Admin Mode required, or this account cannot be signed in as',
    HttpErrorResponse,
  )
  @ApiZodResponse(404, 'Unknown user, or impersonation is switched off', HttpErrorResponse)
  @ApiZodResponse(409, 'Another sign-in as a user is still active', HttpErrorResponse)
  start(
    @Body({ schema: StartImpersonationRequestSchema }) body: StartImpersonationRequest,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: AdminHttpRequest,
  ): Promise<StartImpersonationResponse> {
    return this.impersonations.start(
      { userId: user.id, sessionId, request: adminRequestFacts(request) },
      body,
    );
  }

  @Delete(':impersonationId')
  @HttpCode(200)
  @ApiOperation({ summary: 'End a sign-in as a user', operationId: 'Admin_stopImpersonation' })
  @ApiZodResponse(200, 'Ended', EndedResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, 'Admin Mode required', HttpErrorResponse)
  @ApiZodResponse(404, 'No such active sign-in of this admin', HttpErrorResponse)
  async stop(
    @Param({ schema: ImpersonationIdParamsSchema }) { impersonationId }: ImpersonationIdParams,
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: AdminHttpRequest,
  ): Promise<{ ended: true }> {
    await this.impersonations.stopByAdmin(
      { userId: user.id, sessionId, request: adminRequestFacts(request) },
      impersonationId,
    );
    return { ended: true };
  }
}
