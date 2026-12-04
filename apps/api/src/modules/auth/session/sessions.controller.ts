import { Controller, Delete, Get, HttpCode, Param } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { z } from 'zod';
import {
  type AuthSessionParams,
  AuthSessionParamsSchema,
  type AuthSessionsResponse,
  AuthSessionsResponseSchema,
  AuthSessionNotFoundResponseSchema,
  HttpErrorResponse,
  type RevokeAuthSessionResponse,
  RevokeAuthSessionResponseSchema,
  type RevokeOtherAuthSessionsResponse,
  RevokeOtherAuthSessionsResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { CurrentSessionId } from '../decorators/current-session-id.decorator.js';
import { CurrentUser } from '../decorators/current-user.decorator.js';
import { SessionsService } from './sessions.service.js';

const unauthorizedSchema = HttpErrorResponse.pick({
  statusCode: true,
  code: true,
  message: true,
});

/** A malformed id fails validation; the caller's own session is refused with `request.invalid`. */
const revokeBadRequestSchema = z.union([
  ValidationErrorResponse,
  HttpErrorResponse.extend({ statusCode: z.literal(400), code: z.literal('request.invalid') }),
]);

/** HTTP adapter only: validation here, rules in SessionsService and SessionRepository. */
@Controller('auth/sessions')
@ApiBearerAuth()
export class SessionsController {
  constructor(private readonly sessionsService: SessionsService) {}

  @Get()
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'List active account sessions', operationId: 'Auth_listSessions' })
  @ApiZodResponse(200, 'Active sessions of the current account', AuthSessionsResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedSchema)
  list(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() currentSessionId: string,
  ): Promise<AuthSessionsResponse> {
    return this.sessionsService.list(user.id, currentSessionId);
  }

  @Delete(':sessionId')
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({ summary: 'Revoke a specific session', operationId: 'Auth_revokeSession' })
  @ApiZodResponse(200, 'Session revoked', RevokeAuthSessionResponseSchema)
  @ApiZodResponse(400, 'Invalid session id, or the current session', revokeBadRequestSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedSchema)
  @ApiZodResponse(404, 'Session not found', AuthSessionNotFoundResponseSchema)
  revokeOne(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() currentSessionId: string,
    @Param({ schema: AuthSessionParamsSchema }) { sessionId }: AuthSessionParams,
  ): Promise<RevokeAuthSessionResponse> {
    return this.sessionsService.revokeOne(user.id, sessionId, currentSessionId);
  }

  @Delete()
  @HttpCode(200)
  @RequireAccess({ kind: 'authenticated' })
  @ApiOperation({
    summary: 'Revoke all sessions except the current one',
    operationId: 'Auth_revokeOtherSessions',
  })
  @ApiZodResponse(200, 'Other sessions revoked', RevokeOtherAuthSessionsResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedSchema)
  revokeOthers(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() currentSessionId: string,
  ): Promise<RevokeOtherAuthSessionsResponse> {
    return this.sessionsService.revokeOthers(user.id, currentSessionId);
  }
}
