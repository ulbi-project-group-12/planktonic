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
  type AppleNonceResponse,
  AppleNonceResponseSchema,
  type AppleSignInRequest,
  AppleSignInRequestSchema,
  ExternalRateLimitResponseSchema,
  ExternalSigninRefusedResponseSchema,
  ExternalTokenInvalidResponseSchema,
  HttpErrorResponse,
  LoginTwoFactorRequiredResponseSchema,
  type LoginResponse,
  LoginResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import type { RequestHeaders } from '../../../core/client/client-platform.js';
import { requestLocale } from '../../../core/i18n/request-locale.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { Public } from '../decorators/public.decorator.js';
import { deliverRefreshToken } from '../session/refresh-delivery.js';
import { requestSessionClient } from '../session/session-client.js';
import { AppleSignInService } from './apple.service.js';

interface HeaderResponse {
  setHeader(name: string, value: string): unknown;
}

/** RFC 6585: a 429 names the wait in Retry-After too, for clients that do not read the body. */
async function withRetryAfter<T>(response: HeaderResponse, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof HttpException && error.getStatus() === 429) {
      const limit = ExternalRateLimitResponseSchema.safeParse(error.getResponse());
      if (limit.success) response.setHeader('Retry-After', String(limit.data.retryAfterSeconds));
    }
    throw error;
  }
}

/** Sign in with Apple (UL-522): one flow for the iOS app, the web and Android. */
@Controller('auth/apple')
export class AppleController {
  constructor(private readonly service: AppleSignInService) {}

  @Post('nonce')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get a nonce for Sign in with Apple',
    description:
      'A single-use nonce, valid for ten minutes. The native apps pass Apple its SHA-256 (lowercase hex), the web the value itself; the identity token carries it back. Also names the Services ID and return URL for Sign in with Apple JS.',
    operationId: 'Auth_appleNonce',
  })
  @ApiZodResponse(200, 'The nonce', AppleNonceResponseSchema)
  @ApiZodResponse(429, 'Too many attempts from this client', ExternalRateLimitResponseSchema)
  @ApiZodResponse(503, 'Sign in with Apple is unavailable', HttpErrorResponse)
  nonce(
    @Ip() ip: string,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<AppleNonceResponse> {
    return withRetryAfter(response, () => this.service.createNonce(ip));
  }

  @Post()
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign in with an Apple identity token',
    description:
      'Verifies the identity token (ES256 signature, issuer, audience, expiry, nonce) and signs the Apple account in: by its link, else by a verified matching address (a private relay address included), else as a new account named by `name`. The authorization code is exchanged for the refresh token Apple needs to revoke the authorization on account deletion. The web gets the refresh token as the cookie, a native app (`X-Client`) in the body. An account with two-factor authentication answers the 401 challenge of the password sign-in.',
    operationId: 'Auth_appleSignIn',
  })
  @ApiZodResponse(200, 'Access token issued', LoginResponseSchema)
  @ApiZodResponse(400, 'A body that fails the contract', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'An invalid token or nonce, a deactivated account, or the second factor is due',
    z.union([
      ExternalTokenInvalidResponseSchema,
      LoginTwoFactorRequiredResponseSchema,
      HttpErrorResponse,
    ]),
  )
  @ApiZodResponse(
    403,
    'This Apple account cannot sign in here',
    ExternalSigninRefusedResponseSchema,
  )
  @ApiZodResponse(429, 'Too many attempts from this client', ExternalRateLimitResponseSchema)
  @ApiZodResponse(503, 'Sign in with Apple is unavailable', HttpErrorResponse)
  signIn(
    @Body({ schema: AppleSignInRequestSchema }) body: AppleSignInRequest,
    @Ip() ip: string,
    @Req()
    request: { headers: RequestHeaders & { 'user-agent'?: string; 'accept-language'?: string } },
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<LoginResponse> {
    const client = requestSessionClient(request.headers);
    return withRetryAfter(response, async () => {
      const { accessToken, refreshToken } = await this.service.signIn(
        body,
        request.headers['user-agent'],
        requestLocale(request.headers['accept-language']),
        ip,
        client,
      );
      return { accessToken, ...deliverRefreshToken(response, client, refreshToken) };
    });
  }
}
