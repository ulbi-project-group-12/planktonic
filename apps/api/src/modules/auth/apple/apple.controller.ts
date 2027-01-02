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
import { ApiExcludeEndpoint, ApiOperation } from '@nestjs/swagger';
import {
  type AppleAndroidCompleteRequest,
  AppleAndroidCompleteRequestSchema,
  type AppleAndroidStartRequest,
  AppleAndroidStartRequestSchema,
  type AppleAndroidStartResponse,
  AppleAndroidStartResponseSchema,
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
import { apiError } from '../../../core/errors/api-error.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import { hashInviteToken } from '../../workspace/invite-token.js';
import { Public } from '../decorators/public.decorator.js';
import { deliverRefreshToken } from '../session/refresh-delivery.js';
import { requestSessionClient } from '../session/session-client.js';
import { AppleSignInService } from './apple.service.js';

interface HeaderResponse {
  setHeader(name: string, value: string): unknown;
}

interface RedirectResponse extends HeaderResponse {
  redirect(status: number, url: string): void;
}

interface ClientRequest {
  headers: RequestHeaders & { 'user-agent'?: string; 'accept-language'?: string };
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
    'An invalid token or nonce, or the second factor is due',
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
    const { inviteToken, ...signIn } = body;
    return withRetryAfter(response, async () => {
      const { accessToken, refreshToken } = await this.service.signIn(
        {
          ...signIn,
          inviteTokenHash: inviteToken === undefined ? undefined : hashInviteToken(inviteToken),
        },
        request.headers['user-agent'],
        requestLocale(request.headers['accept-language']),
        ip,
        client,
      );
      return { accessToken, ...deliverRefreshToken(response, client, refreshToken) };
    });
  }

  @Post('android/start')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start Sign in with Apple on Android',
    description:
      'Apple has no Android SDK: open `authorizeUrl` in a Custom Tab. Apple posts its answer to the api, which sends the browser to `APPLE_SIGNIN_ANDROID_REDIRECT_URI` with `code` and `state` (or `error`: cancelled, failed, invalid_state, unavailable). Spend the code with the PKCE verifier on `POST /api/auth/apple/android/complete` within two minutes.',
    operationId: 'Auth_appleAndroidStart',
  })
  @ApiZodResponse(
    200,
    'Apple authorization address and the flow state',
    AppleAndroidStartResponseSchema,
  )
  @ApiZodResponse(400, 'A body that fails the contract', ValidationErrorResponse)
  @ApiZodResponse(429, 'Too many attempts from this client', ExternalRateLimitResponseSchema)
  @ApiZodResponse(503, 'Sign in with Apple on Android is unavailable', HttpErrorResponse)
  startAndroid(
    @Body({ schema: AppleAndroidStartRequestSchema }) body: AppleAndroidStartRequest,
    @Ip() ip: string,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<AppleAndroidStartResponse> {
    return withRetryAfter(response, () => this.service.startAndroid(body, ip));
  }

  /**
   * Apple's form_post return URL of the Android flow: called by Apple, never by a client, so it is
   * left out of the OpenAPI document (and the generated clients). Keeps the answer under a one-time
   * code and redirects (302) to the app deep link with `code` and `state`, or `error`.
   */
  @Post('android-callback')
  @Public()
  @ApiExcludeEndpoint()
  async androidCallback(
    // Validated by the service, which answers a malformed post with the deep link's error.
    @Body() form: unknown,
    @Res() response: RedirectResponse,
  ): Promise<void> {
    const target = await this.service.relayAndroid(form);
    if (!target) throw apiError(503, 'auth.external_unavailable');
    // The one-time code is in the URL: no caching, and no Referer to whatever the app opens.
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.redirect(302, target);
  }

  @Post('android/complete')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Finish Sign in with Apple on Android',
    description:
      'Spends the deep link code with the PKCE verifier and signs in like `POST /api/auth/apple`, including the two-factor challenge. Send `X-Client: android` for the refresh token in the body.',
    operationId: 'Auth_appleAndroidComplete',
  })
  @ApiZodResponse(200, 'Access token issued', LoginResponseSchema)
  @ApiZodResponse(400, 'A body that fails the contract', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'An unknown or spent code, a wrong verifier, an invalid token, or the second factor is due',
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
  @ApiZodResponse(503, 'Sign in with Apple on Android is unavailable', HttpErrorResponse)
  completeAndroid(
    @Body({ schema: AppleAndroidCompleteRequestSchema }) body: AppleAndroidCompleteRequest,
    @Ip() ip: string,
    @Req() request: ClientRequest,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<LoginResponse> {
    const client = requestSessionClient(request.headers);
    return withRetryAfter(response, async () => {
      const { accessToken, refreshToken } = await this.service.completeAndroid(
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
