import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type ReauthCodeResponse,
  ReauthCodeResponseSchema,
  ReauthRateLimitResponseSchema,
  type ReauthRequest,
  ReauthRequestSchema,
  type ReauthResponse,
  ReauthResponseSchema,
  type ReauthStatusResponse,
  ReauthStatusResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { HttpException } from '@nestjs/common';
import { z } from 'zod';
import { RequireAccess } from '../../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { CurrentSessionId } from '../decorators/current-session-id.decorator.js';
import { CurrentUser } from '../decorators/current-user.decorator.js';
import { type ReauthRequestFacts, ReauthService } from './reauth.service.js';

const unauthorizedResponse = z.object({
  statusCode: z.literal(401),
  message: z.string(),
  error: z.literal('Unauthorized'),
});

interface HeaderResponse {
  setHeader(name: string, value: string): unknown;
}

export interface ReauthHttpRequest {
  id?: unknown;
  ip?: string;
  headers: { 'user-agent'?: string; 'accept-language'?: string };
}

/** pino-http's request id, the client IP and User-Agent: what the audit row of a proof keeps. */
export function requestFacts(request: ReauthHttpRequest): ReauthRequestFacts {
  return {
    requestId:
      typeof request.id === 'string' || typeof request.id === 'number' ? String(request.id) : null,
    ip: request.ip ?? null,
    userAgent: request.headers['user-agent'] ?? null,
  };
}

/** RFC 6585: the 429 body carries the wait, and so does Retry-After for non-JSON clients. */
async function withRetryAfter<T>(response: HeaderResponse, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof HttpException && error.getStatus() === 429) {
      const limit = ReauthRateLimitResponseSchema.safeParse(error.getResponse());
      if (limit.success) response.setHeader('Retry-After', String(limit.data.retryAfterSeconds));
    }
    throw error;
  }
}

/**
 * Re-authentication of the current session (UL-484): routes marked `@RequireRecentAuth()` answer
 * 403 `auth.reauth_required` until the session proves its owner here; the proof holds 10 minutes.
 */
@Controller('auth/reauth')
@RequireAccess({ kind: 'authenticated' })
@ApiBearerAuth()
export class ReauthController {
  constructor(private readonly reauth: ReauthService) {}

  @Get()
  @ApiOperation({
    summary: 'How the account re-authenticates, and the current session window',
    operationId: 'Auth_reauthStatus',
  })
  @ApiZodResponse(200, 'Re-authentication method and window', ReauthStatusResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  status(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
  ): Promise<ReauthStatusResponse> {
    return this.reauth.status(user.id, sessionId);
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Re-authenticate the current session with the password or an emailed code',
    operationId: 'Auth_reauth',
  })
  @ApiZodResponse(200, 'The session re-authenticated', ReauthResponseSchema)
  @ApiZodResponse(400, 'Invalid password or code fields', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, 'Incorrect password or code', HttpErrorResponse)
  @ApiZodResponse(409, 'The account proves itself with the other method', HttpErrorResponse)
  @ApiZodResponse(429, 'Too many failed attempts', ReauthRateLimitResponseSchema)
  reauthenticate(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Body({ schema: ReauthRequestSchema }) body: ReauthRequest,
    @Req() request: ReauthHttpRequest,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<ReauthResponse> {
    return withRetryAfter(response, () =>
      this.reauth.reauthenticate(
        { userId: user.id, sessionId, request: requestFacts(request) },
        body,
      ),
    );
  }

  @Post('code')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Email a re-authentication code to a passwordless account',
    operationId: 'Auth_reauthSendCode',
  })
  @ApiZodResponse(200, 'The code was sent to the profile address', ReauthCodeResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(409, 'The account re-authenticates with its password', HttpErrorResponse)
  @ApiZodResponse(429, 'A code was sent less than a minute ago', ReauthRateLimitResponseSchema)
  @ApiZodResponse(503, 'Mail is not configured on this server', HttpErrorResponse)
  sendCode(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: ReauthHttpRequest,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<ReauthCodeResponse> {
    return withRetryAfter(response, () =>
      this.reauth.sendCode(
        { userId: user.id, sessionId, request: requestFacts(request) },
        request.headers['accept-language'],
      ),
    );
  }
}
