import { Body, Controller, Get, HttpCode, HttpStatus, Ip, Post, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  LoginRateLimitResponseSchema,
  type LoginResponse,
  LoginResponseSchema,
  LogoutResponseSchema,
  type TwoFactorDisableRequest,
  TwoFactorDisableRequestSchema,
  type TwoFactorLoginRequest,
  TwoFactorLoginRequestSchema,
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
import { CurrentUser } from '../decorators/current-user.decorator.js';
import { Public } from '../decorators/public.decorator.js';
import { refreshCookieValue } from '../session/session.cookie.js';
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

@Controller('auth')
export class TwoFactorController {
  constructor(private readonly twoFactor: TwoFactorService) {}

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
  @ApiOperation({ summary: 'Start TOTP setup', operationId: 'Auth_twoFactorSetupStart' })
  @ApiZodResponse(200, 'TOTP secret and provisioning URL', TwoFactorSetupStartResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(409, 'Two-factor authentication is already enabled', conflictResponse)
  startSetup(@CurrentUser() user: AuthenticatedUser): Promise<TwoFactorSetupStartResponse> {
    return this.twoFactor.startSetup(user);
  }

  @Post('two-factor/confirm')
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm TOTP setup', operationId: 'Auth_twoFactorSetupConfirm' })
  @ApiZodResponse(200, 'Two-factor authentication enabled', TwoFactorSetupConfirmResponseSchema)
  @ApiZodResponse(400, 'Invalid code field', ValidationErrorResponse)
  @ApiZodResponse(401, 'Invalid authentication code', unauthorizedResponse)
  @ApiZodResponse(409, 'Setup state conflict', conflictResponse)
  confirmSetup(
    @CurrentUser() user: AuthenticatedUser,
    @Body({ schema: TwoFactorSetupConfirmRequestSchema }) body: TwoFactorSetupConfirmRequest,
  ): Promise<TwoFactorSetupConfirmResponse> {
    return this.twoFactor.confirmSetup(user, body.code);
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
  @ApiZodResponse(401, 'Invalid password or authentication code', unauthorizedResponse)
  @ApiZodResponse(409, 'Two-factor authentication is not enabled', conflictResponse)
  async disable(
    @CurrentUser() user: AuthenticatedUser,
    @Body({ schema: TwoFactorDisableRequestSchema }) body: TwoFactorDisableRequest,
  ): Promise<Record<string, never>> {
    await this.twoFactor.disable(user, body.password, body.code);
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
  @ApiZodResponse(401, 'Invalid password or authentication code', unauthorizedResponse)
  @ApiZodResponse(409, 'Two-factor authentication is not enabled', conflictResponse)
  recoveryCodes(
    @CurrentUser() user: AuthenticatedUser,
    @Body({ schema: TwoFactorDisableRequestSchema }) body: TwoFactorDisableRequest,
  ): Promise<TwoFactorRecoveryCodesResponse> {
    return this.twoFactor.regenerateRecoveryCodes(user, body.password, body.code);
  }

  @Post('login/two-factor')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Complete a password sign-in with a second factor',
    operationId: 'Auth_twoFactorLogin',
  })
  @ApiZodResponse(200, 'Access token issued', LoginResponseSchema)
  @ApiZodResponse(400, 'Invalid ticket or code fields', ValidationErrorResponse)
  @ApiZodResponse(401, 'Invalid sign-in ticket or authentication code', unauthorizedResponse)
  @ApiZodResponse(429, 'Too many login attempts', LoginRateLimitResponseSchema)
  async completeLogin(
    @Body({ schema: TwoFactorLoginRequestSchema }) body: TwoFactorLoginRequest,
    @Ip() ip: string,
    @Req() request: { headers: { 'user-agent'?: string; 'accept-language'?: string } },
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): unknown },
  ): Promise<LoginResponse> {
    const { accessToken, refreshToken } = await this.twoFactor.completeLogin(
      body,
      ip,
      request.headers['user-agent'],
      requestLocale(request.headers['accept-language']),
    );
    const secure = process.env.NODE_ENV === 'production';
    response.setHeader('Set-Cookie', refreshCookieValue(refreshToken, secure));
    return { accessToken };
  }
}
