import { Body, Controller, HttpCode, HttpStatus, Ip, Post, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type EmailVerificationConfirmRequest,
  EmailVerificationConfirmRequestSchema,
  type EmailVerificationConfirmResponse,
  EmailVerificationConfirmResponseSchema,
  EmailVerificationRateLimitResponseSchema,
  type EmailVerificationResendResponse,
  EmailVerificationResendResponseSchema,
  HttpErrorResponse,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import { RequireAccess } from '../../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { AllowUnverifiedEmail } from '../decorators/allow-unverified-email.decorator.js';
import { CurrentUser } from '../decorators/current-user.decorator.js';
import { Public } from '../decorators/public.decorator.js';
import { EmailVerificationService, type ResendContext } from './email-verification.service.js';
import { type HeaderResponse, withRetryAfter } from './retry-after.js';

const unauthorizedResponse = z.object({
  statusCode: z.literal(401),
  message: z.literal('Unauthorized'),
});

interface HeaderRequest {
  headers: { 'accept-language'?: string };
}

/**
 * Email confirmation (UL-158). Confirm is public: the letter's token is the credential, and it
 * reaches the api only in this POST body — the link carries it in the fragment, so it never
 * appears in an access log. Resend needs a session but not a confirmed address: it is the way
 * out for the very person the gate holds.
 */
@Controller('auth/verify-email')
export class EmailVerificationController {
  constructor(private readonly service: EmailVerificationService) {}

  @Post()
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Confirm the address with the token of the letter',
    description:
      'Spends the token: it works once, for its TTL, and a resend cancels it. A used token is a 409 (the address is already confirmed), an expired, superseded or unknown one a 410.',
    operationId: 'Auth_confirmEmailVerification',
  })
  @ApiZodResponse(200, 'Address confirmed', EmailVerificationConfirmResponseSchema)
  @ApiZodResponse(400, 'Invalid token shape', ValidationErrorResponse)
  @ApiZodResponse(409, 'Token already used', HttpErrorResponse)
  @ApiZodResponse(410, 'Token expired, superseded or unknown', HttpErrorResponse)
  async confirm(
    @Body({ schema: EmailVerificationConfirmRequestSchema }) body: EmailVerificationConfirmRequest,
  ): Promise<EmailVerificationConfirmResponse> {
    await this.service.confirm(body.token);
    return { status: 'confirmed' };
  }

  @Post('resend')
  @RequireAccess({ kind: 'authenticated' })
  @AllowUnverifiedEmail()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Send a new confirmation letter',
    description:
      'The letter goes to the session account’s own address, so the answer tells nothing a stranger could use. A new letter cancels the previous one.',
    operationId: 'Auth_resendEmailVerification',
  })
  @ApiZodResponse(202, 'Letter accepted for sending', EmailVerificationResendResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(
    429,
    'Too many letters for this account or client',
    EmailVerificationRateLimitResponseSchema,
  )
  @ApiZodResponse(503, 'Email confirmation is unavailable', HttpErrorResponse)
  resend(
    @CurrentUser() user: AuthenticatedUser,
    @Ip() ip: string,
    @Req() request: HeaderRequest,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<EmailVerificationResendResponse> {
    const context: ResendContext = {
      ip,
      acceptLanguage: request.headers['accept-language'],
    };
    return withRetryAfter(response, () => this.service.resend(user, context));
  }
}
