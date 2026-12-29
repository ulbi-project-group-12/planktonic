import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Ip,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type PasswordResetConfirmRequest,
  type PasswordResetConfirmResponse,
  PasswordResetConfirmRequestSchema,
  PasswordResetConfirmResponseSchema,
  PasswordResetRateLimitResponseSchema,
  type PasswordResetRequest,
  type PasswordResetRequestResponse,
  PasswordResetRequestResponseSchema,
  PasswordResetRequestSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import type { RequestHeaders } from '../../../core/client/client-platform.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { Public } from '../decorators/public.decorator.js';
import { PasswordResetService, type PasswordResetContext } from './password-reset.service.js';

interface HeaderRequest {
  /** pino-http's id, for the audit row of a cancelled recovery. */
  id?: unknown;
  headers: RequestHeaders & { 'user-agent'?: string; 'accept-language'?: string };
}

interface HeaderResponse {
  setHeader(name: string, value: string): unknown;
}

function contextOf(ip: string, request: HeaderRequest): PasswordResetContext {
  return {
    ip,
    userAgent: request.headers['user-agent'],
    acceptLanguage: request.headers['accept-language'],
    requestId:
      typeof request.id === 'string' || typeof request.id === 'number' ? String(request.id) : null,
  };
}

/** RFC 6585: a 429 names the wait in Retry-After too, for clients that do not read the body. */
async function withRetryAfter<T>(response: HeaderResponse, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof HttpException && error.getStatus() === 429) {
      const limit = PasswordResetRateLimitResponseSchema.safeParse(error.getResponse());
      if (limit.success) response.setHeader('Retry-After', String(limit.data.retryAfterSeconds));
    }
    throw error;
  }
}

/**
 * Password reset by one-time email link (UL-754). Both routes are public: the letter is the
 * credential. The token travels in the URL fragment of the web page and reaches the api only in
 * the confirm POST body, so it never appears in an access log.
 */
@Controller('auth/password-reset')
export class PasswordResetController {
  constructor(private readonly service: PasswordResetService) {}

  @Post('request')
  @Public()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Email a password reset link',
    description:
      'Always 202 for a well-formed address, registered or not, so the answer reveals nothing.',
    operationId: 'Auth_requestPasswordReset',
  })
  @ApiZodResponse(
    202,
    'Request accepted; a letter is sent only if the address belongs to an active account',
    PasswordResetRequestResponseSchema,
  )
  @ApiZodResponse(400, 'Invalid address', ValidationErrorResponse)
  @ApiZodResponse(
    429,
    'Too many reset letters for this address or client',
    PasswordResetRateLimitResponseSchema,
  )
  @ApiZodResponse(503, 'Password reset is unavailable', HttpErrorResponse)
  request(
    @Body({ schema: PasswordResetRequestSchema }) body: PasswordResetRequest,
    @Ip() ip: string,
    @Req() request: HeaderRequest,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<PasswordResetRequestResponse> {
    return withRetryAfter(response, () => this.service.request(body, contextOf(ip, request)));
  }

  @Post('confirm')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reset the password with the emailed token',
    description:
      'Spends the one-time token, replaces the password and revokes every session of the account. Two-factor authentication, passkeys and linked external accounts survive, unless the address was never confirmed: then two-factor authentication and passkeys set up before are removed. A started two-factor recovery is cancelled. The answer names the passkeys and linked accounts that remain.',
    operationId: 'Auth_confirmPasswordReset',
  })
  @ApiZodResponse(
    200,
    'Password reset; every session was revoked',
    PasswordResetConfirmResponseSchema,
  )
  @ApiZodResponse(400, 'Password fails the policy', ValidationErrorResponse)
  @ApiZodResponse(410, 'Invalid, used or expired token', HttpErrorResponse)
  @ApiZodResponse(429, 'Too many attempts from this client', PasswordResetRateLimitResponseSchema)
  @ApiZodResponse(503, 'Password reset is unavailable', HttpErrorResponse)
  confirm(
    @Body({ schema: PasswordResetConfirmRequestSchema }) body: PasswordResetConfirmRequest,
    @Ip() ip: string,
    @Req() request: HeaderRequest,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<PasswordResetConfirmResponse> {
    return withRetryAfter(response, () => this.service.confirm(body, contextOf(ip, request)));
  }
}
