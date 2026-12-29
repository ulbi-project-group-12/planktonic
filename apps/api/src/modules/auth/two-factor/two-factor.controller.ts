import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Ip,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  LoginRateLimitResponseSchema,
  type LoginResponse,
  LoginResponseSchema,
  LogoutResponseSchema,
  type TwoFactorDisableRequest,
  TwoFactorDisableRequestSchema,
  type TwoFactorLoginRequest,
  TwoFactorLoginRequestSchema,
  type TwoFactorRecoveryCancelRequest,
  TwoFactorRecoveryCancelRequestSchema,
  type TwoFactorRecoveryCancelResponse,
  TwoFactorRecoveryCancelResponseSchema,
  TwoFactorRecoveryRateLimitResponseSchema,
  type TwoFactorRecoveryRequest,
  type TwoFactorRecoveryRequestResponse,
  TwoFactorRecoveryRequestResponseSchema,
  TwoFactorRecoveryRequestSchema,
  TwoFactorRateLimitResponseSchema,
  type TwoFactorRecoveryCodesResponse,
  TwoFactorRecoveryCodesResponseSchema,
  type TwoFactorSetupConfirmRequest,
  TwoFactorSetupConfirmRequestSchema,
  type TwoFactorSetupConfirmResponse,
  TwoFactorSetupConfirmResponseSchema,
  type TwoFactorSetupStartResponse,
  TwoFactorSetupStartResponseSchema,
  type TwoFactorStatusResponse,
  TwoFactorStatusResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import { RequireAccess } from '../../../core/access/access.decorator.js';
import { requestLocale } from '../../../core/i18n/request-locale.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { CurrentSessionId } from '../decorators/current-session-id.decorator.js';
import { CurrentUser } from '../decorators/current-user.decorator.js';
import { Public } from '../decorators/public.decorator.js';
import type { RequestHeaders } from '../../../core/client/client-platform.js';
import { deliverRefreshToken } from '../session/refresh-delivery.js';
import { requestSessionClient } from '../session/session-client.js';
import { RequireRecentAuth } from '../reauth/recent-auth.guard.js';
import { TwoFactorSetupAllowedGuard } from './two-factor-setup-allowed.guard.js';
import { TwoFactorRecoveryService } from './two-factor-recovery.service.js';
import { TwoFactorService } from './two-factor.service.js';

const unauthorizedResponse = z.object({
  statusCode: z.literal(401),
  message: z.string(),
  error: z.literal('Unauthorized'),
});

const conflictResponse = z.object({
  statusCode: z.literal(409),
  message: z.string(),
  error: z.literal('Conflict'),
});

interface HeaderResponse {
  setHeader(name: string, value: string): unknown;
}

/** RFC 6585: the 429 body carries the wait, and so does Retry-After for non-JSON clients. */
async function withTwoFactorRetryAfter<T>(
  response: HeaderResponse,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof HttpException && error.getStatus() === 429) {
      const limit = z
        .object({ retryAfterSeconds: z.number().int().positive() })
        .safeParse(error.getResponse());
      if (limit.success) response.setHeader('Retry-After', String(limit.data.retryAfterSeconds));
    }
    throw error;
  }
}

@Controller('auth')
export class TwoFactorController {
  constructor(
    private readonly twoFactor: TwoFactorService,
    private readonly recovery: TwoFactorRecoveryService,
  ) {}

  @Get('two-factor')
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Get two-factor authentication status',
    operationId: 'Auth_twoFactorStatus',
  })
  @ApiZodResponse(200, 'Two-factor authentication status', TwoFactorStatusResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  status(@CurrentUser() user: AuthenticatedUser): Promise<TwoFactorStatusResponse> {
    return this.twoFactor.status(user);
  }

  @Post('two-factor/setup')
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  // UL-484: a hijacked session must not bind its own authenticator, so the secret is issued only
  // to a session that proved its owner in the last 10 minutes (POST /auth/reauth).
  @RequireRecentAuth(TwoFactorSetupAllowedGuard)
  @ApiOperation({ summary: 'Start TOTP setup', operationId: 'Auth_twoFactorSetupStart' })
  @ApiZodResponse(200, 'TOTP secret and provisioning URL', TwoFactorSetupStartResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, 'Re-authentication required (auth.reauth_required)', HttpErrorResponse)
  @ApiZodResponse(409, 'Two-factor authentication is already enabled', conflictResponse)
  startSetup(@CurrentUser() user: AuthenticatedUser): Promise<TwoFactorSetupStartResponse> {
    return this.twoFactor.startSetup(user);
  }

  @Post('two-factor/confirm')
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  // UL-484: checked again at the binding step; the window does not slide.
  @RequireRecentAuth()
  @ApiOperation({ summary: 'Confirm TOTP setup', operationId: 'Auth_twoFactorSetupConfirm' })
  @ApiZodResponse(200, 'Two-factor authentication enabled', TwoFactorSetupConfirmResponseSchema)
  @ApiZodResponse(400, 'Invalid code field', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(
    403,
    'Invalid authentication code, or re-authentication required (auth.reauth_required)',
    HttpErrorResponse,
  )
  @ApiZodResponse(409, 'Setup state conflict', conflictResponse)
  @ApiZodResponse(429, 'Too many authentication code attempts', TwoFactorRateLimitResponseSchema)
  confirmSetup(
    @CurrentUser() user: AuthenticatedUser,
    @Body({ schema: TwoFactorSetupConfirmRequestSchema }) body: TwoFactorSetupConfirmRequest,
    @CurrentSessionId() currentSessionId: string,
    @Req()
    request: {
      id?: unknown;
      ip?: string;
      headers: { 'accept-language'?: string; 'user-agent'?: string };
    },
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<TwoFactorSetupConfirmResponse> {
    return withTwoFactorRetryAfter(response, () =>
      this.twoFactor.confirmSetup(
        user,
        body.code,
        currentSessionId,
        request.headers['accept-language'],
        {
          requestId:
            typeof request.id === 'string' || typeof request.id === 'number'
              ? String(request.id)
              : null,
          ip: request.ip ?? null,
          userAgent: request.headers['user-agent'] ?? null,
        },
      ),
    );
  }

  @Post('two-factor/disable')
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Disable two-factor authentication',
    operationId: 'Auth_twoFactorDisable',
  })
  @ApiZodResponse(200, 'Two-factor authentication disabled', LogoutResponseSchema)
  @ApiZodResponse(400, 'Invalid password or code fields', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, 'Invalid password or authentication code', HttpErrorResponse)
  @ApiZodResponse(409, 'Two-factor authentication is not enabled', conflictResponse)
  @ApiZodResponse(429, 'Too many authentication code attempts', TwoFactorRateLimitResponseSchema)
  async disable(
    @CurrentUser() user: AuthenticatedUser,
    @Body({ schema: TwoFactorDisableRequestSchema }) body: TwoFactorDisableRequest,
    @CurrentSessionId() currentSessionId: string,
    @Req() request: { headers: { 'accept-language'?: string } },
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<Record<string, never>> {
    await withTwoFactorRetryAfter(response, () =>
      this.twoFactor.disable(
        user,
        body.password,
        body.code,
        currentSessionId,
        request.headers['accept-language'],
      ),
    );
    return {};
  }

  @Post('two-factor/recovery-codes')
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Regenerate recovery codes',
    operationId: 'Auth_twoFactorRecoveryCodes',
  })
  @ApiZodResponse(200, 'New recovery codes', TwoFactorRecoveryCodesResponseSchema)
  @ApiZodResponse(400, 'Invalid password or code fields', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, 'Invalid password or authentication code', HttpErrorResponse)
  @ApiZodResponse(409, 'Two-factor authentication is not enabled', conflictResponse)
  @ApiZodResponse(429, 'Too many authentication code attempts', TwoFactorRateLimitResponseSchema)
  recoveryCodes(
    @CurrentUser() user: AuthenticatedUser,
    @Body({ schema: TwoFactorDisableRequestSchema }) body: TwoFactorDisableRequest,
    @CurrentSessionId() currentSessionId: string,
    @Req() request: { headers: { 'accept-language'?: string } },
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<TwoFactorRecoveryCodesResponse> {
    return withTwoFactorRetryAfter(response, () =>
      this.twoFactor.regenerateRecoveryCodes(
        user,
        body.password,
        body.code,
        currentSessionId,
        request.headers['accept-language'],
      ),
    );
  }

  @Post('login/two-factor/recovery')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start delayed two-factor account recovery',
    operationId: 'Auth_twoFactorRecoveryRequest',
  })
  @ApiZodResponse(200, 'Recovery requested', TwoFactorRecoveryRequestResponseSchema)
  @ApiZodResponse(400, 'Invalid ticket field', ValidationErrorResponse)
  @ApiZodResponse(401, 'Invalid or expired sign-in ticket', HttpErrorResponse)
  @ApiZodResponse(409, 'Recovery is unavailable for this account', HttpErrorResponse)
  @ApiZodResponse(429, 'Too many recovery requests', TwoFactorRecoveryRateLimitResponseSchema)
  @ApiZodResponse(503, 'Recovery mail is unavailable', HttpErrorResponse)
  requestRecovery(
    @Body({ schema: TwoFactorRecoveryRequestSchema }) body: TwoFactorRecoveryRequest,
    @Ip() ip: string,
    @Req()
    request: {
      id?: unknown;
      headers: { 'user-agent'?: string; 'accept-language'?: string };
    },
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<TwoFactorRecoveryRequestResponse> {
    return withTwoFactorRetryAfter(response, () =>
      this.recovery.request(body, {
        ip,
        userAgent: request.headers['user-agent'],
        acceptLanguage: request.headers['accept-language'],
        requestId:
          typeof request.id === 'string' || typeof request.id === 'number'
            ? String(request.id)
            : null,
      }),
    );
  }

  @Post('login/two-factor/recovery/cancel')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Cancel delayed two-factor account recovery',
    operationId: 'Auth_twoFactorRecoveryCancel',
  })
  @ApiZodResponse(200, 'Recovery cancellation outcome', TwoFactorRecoveryCancelResponseSchema)
  @ApiZodResponse(
    400,
    'Invalid token shape, or an unknown or expired cancellation token',
    z.union([ValidationErrorResponse, HttpErrorResponse]),
  )
  @ApiZodResponse(409, 'Recovery has already completed', HttpErrorResponse)
  @ApiZodResponse(429, 'Too many recovery requests', TwoFactorRecoveryRateLimitResponseSchema)
  cancelRecovery(
    @Body({ schema: TwoFactorRecoveryCancelRequestSchema }) body: TwoFactorRecoveryCancelRequest,
    @Ip() ip: string,
    @Req()
    request: {
      id?: unknown;
      headers: { 'user-agent'?: string };
    },
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<TwoFactorRecoveryCancelResponse> {
    return withTwoFactorRetryAfter(response, () =>
      this.recovery.cancel(body, {
        ip,
        userAgent: request.headers['user-agent'],
        requestId:
          typeof request.id === 'string' || typeof request.id === 'number'
            ? String(request.id)
            : null,
      }),
    );
  }

  @Post('login/two-factor')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Complete sign-in with a second factor',
    operationId: 'Auth_twoFactorLogin',
  })
  @ApiZodResponse(200, 'Access token issued', LoginResponseSchema)
  @ApiZodResponse(400, 'Invalid ticket or code fields', ValidationErrorResponse)
  @ApiZodResponse(401, 'Invalid sign-in ticket or authentication code', unauthorizedResponse)
  @ApiZodResponse(
    429,
    'Too many login attempts, or too many wrong authenticator codes today',
    z.union([LoginRateLimitResponseSchema, TwoFactorRateLimitResponseSchema]),
  )
  async completeLogin(
    @Body({ schema: TwoFactorLoginRequestSchema }) body: TwoFactorLoginRequest,
    @Ip() ip: string,
    @Req()
    request: { headers: RequestHeaders & { 'user-agent'?: string; 'accept-language'?: string } },
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): unknown },
  ): Promise<LoginResponse> {
    const client = requestSessionClient(request.headers);
    const { accessToken, refreshToken, next } = await withTwoFactorRetryAfter(response, () =>
      this.twoFactor.completeLogin(
        body,
        ip,
        request.headers['user-agent'],
        requestLocale(request.headers['accept-language']),
        client,
      ),
    );
    const delivered = deliverRefreshToken(response, client, refreshToken);
    return next ? { accessToken, ...delivered, next } : { accessToken, ...delivered };
  }
}
