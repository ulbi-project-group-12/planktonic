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
  EmailLinkRateLimitResponseSchema,
  type EmailLinkRequest,
  type EmailLinkRequestResponse,
  EmailLinkRequestResponseSchema,
  EmailLinkRequestSchema,
  type EmailLinkVerifyRequest,
  EmailLinkVerifyRequestSchema,
  HttpErrorResponse,
  LoginTwoFactorRequiredResponseSchema,
  type EmailLinkVerifyResponse,
  EmailLinkVerifyResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { Public } from '../decorators/public.decorator.js';
import type { RequestHeaders } from '../../../core/client/client-platform.js';
import { deliverRefreshToken } from '../session/refresh-delivery.js';
import { requestSessionClient } from '../session/session-client.js';
import { EmailLinkService, type RequestContext } from './email-link.service.js';

interface HeaderRequest {
  headers: RequestHeaders & { 'user-agent'?: string; 'accept-language'?: string };
}

interface HeaderResponse {
  setHeader(name: string, value: string): unknown;
}

function contextOf(ip: string, request: HeaderRequest): RequestContext {
  return {
    ip,
    userAgent: request.headers['user-agent'],
    acceptLanguage: request.headers['accept-language'],
    client: requestSessionClient(request.headers),
  };
}

/** RFC 6585: a 429 names the wait in Retry-After too, for clients that do not read the body. */
async function withRetryAfter<T>(response: HeaderResponse, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof HttpException && error.getStatus() === 429) {
      const limit = EmailLinkRateLimitResponseSchema.safeParse(error.getResponse());
      if (limit.success) response.setHeader('Retry-After', String(limit.data.retryAfterSeconds));
    }
    throw error;
  }
}

/**
 * Passwordless sign-in (UL-458). Both routes are public: the letter is the credential. The link's
 * token travels in the URL fragment of the web page and reaches the api only in this POST body,
 * so it never appears in an access log.
 */
@Controller('auth/email-link')
export class EmailLinkController {
  constructor(private readonly service: EmailLinkService) {}

  @Post()
  @Public()
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Email a sign-in link and code',
    description:
      'Always 202 for a well-formed address, registered or not, so the answer reveals nothing.',
    operationId: 'Auth_requestEmailLink',
  })
  @ApiZodResponse(
    202,
    'Letter sent if the address belongs to an account',
    EmailLinkRequestResponseSchema,
  )
  @ApiZodResponse(400, 'Invalid address', ValidationErrorResponse)
  @ApiZodResponse(
    429,
    'Too many letters for this address or client',
    EmailLinkRateLimitResponseSchema,
  )
  @ApiZodResponse(503, 'Sign-in by email is unavailable', HttpErrorResponse)
  request(
    @Body({ schema: EmailLinkRequestSchema }) body: EmailLinkRequest,
    @Ip() ip: string,
    @Req() request: HeaderRequest,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<EmailLinkRequestResponse> {
    return withRetryAfter(response, () => this.service.request(body, contextOf(ip, request)));
  }

  @Post('verify')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign in with the link token or the emailed code',
    description:
      'Spends the link. A session starts as with a password, or a second-factor ticket is returned when the account has two-factor authentication enabled.',
    operationId: 'Auth_verifyEmailLink',
  })
  @ApiZodResponse(
    200,
    'Access token issued, with the stored return address',
    EmailLinkVerifyResponseSchema,
  )
  @ApiZodResponse(400, 'Invalid, used or expired link or code', HttpErrorResponse)
  @ApiZodResponse(401, 'Two-factor authentication required', LoginTwoFactorRequiredResponseSchema)
  @ApiZodResponse(429, 'Too many attempts from this client', EmailLinkRateLimitResponseSchema)
  @ApiZodResponse(503, 'Sign-in is unavailable', HttpErrorResponse)
  verify(
    @Body({ schema: EmailLinkVerifyRequestSchema }) body: EmailLinkVerifyRequest,
    @Ip() ip: string,
    @Req() request: HeaderRequest,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<EmailLinkVerifyResponse> {
    return withRetryAfter(response, async () => {
      const context = contextOf(ip, request);
      const { accessToken, refreshToken, next } = await this.service.verify(body, context);
      const delivered = deliverRefreshToken(response, context.client ?? 'WEB', refreshToken);
      return next ? { accessToken, ...delivered, next } : { accessToken, ...delivered };
    });
  }
}
