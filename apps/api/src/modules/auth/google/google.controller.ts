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
  type ExternalIdTokenSignInRequest,
  ExternalIdTokenSignInRequestSchema,
  type ExternalNonceResponse,
  ExternalNonceResponseSchema,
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
import { GoogleSignInService } from './google.service.js';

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

/** Sign-in with Google (UL-526): one flow for the web and the native apps. */
@Controller('auth/google')
export class GoogleController {
  constructor(private readonly service: GoogleSignInService) {}

  @Post('nonce')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Get a nonce for sign-in with Google',
    description:
      'A single-use nonce, valid for ten minutes, to pass to Google Sign-In; the ID token carries it back.',
    operationId: 'Auth_googleNonce',
  })
  @ApiZodResponse(200, 'The nonce', ExternalNonceResponseSchema)
  @ApiZodResponse(429, 'Too many attempts from this client', ExternalRateLimitResponseSchema)
  @ApiZodResponse(503, 'Sign-in with Google is unavailable', HttpErrorResponse)
  nonce(
    @Ip() ip: string,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<ExternalNonceResponse> {
    return withRetryAfter(response, async () => ({ nonce: await this.service.createNonce(ip) }));
  }

  @Post()
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign in with a Google ID token',
    description:
      'Verifies the ID token (signature, issuer, audience, expiry, nonce) and signs the Google account in: by its link, else by a verified matching address, else as a new account. The web gets the refresh token as the cookie, a native app (`X-Client`) in the body. An account with two-factor authentication answers the 401 challenge of the password sign-in.',
    operationId: 'Auth_googleSignIn',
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
    'This Google account cannot sign in here',
    ExternalSigninRefusedResponseSchema,
  )
  @ApiZodResponse(429, 'Too many attempts from this client', ExternalRateLimitResponseSchema)
  @ApiZodResponse(503, 'Sign-in with Google is unavailable', HttpErrorResponse)
  signIn(
    @Body({ schema: ExternalIdTokenSignInRequestSchema }) body: ExternalIdTokenSignInRequest,
    @Ip() ip: string,
    @Req()
    request: { headers: RequestHeaders & { 'user-agent'?: string; 'accept-language'?: string } },
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<LoginResponse> {
    const client = requestSessionClient(request.headers);
    return withRetryAfter(response, async () => {
      const { accessToken, refreshToken } = await this.service.signIn(
        body.idToken,
        request.headers['user-agent'],
        requestLocale(request.headers['accept-language']),
        ip,
        client,
      );
      return { accessToken, ...deliverRefreshToken(response, client, refreshToken) };
    });
  }
}
