import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Ip,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  HttpErrorResponse,
  type LoginResponse,
  LoginResponseSchema,
  LogoutResponseSchema,
  type Passkey,
  type PasskeyDeleteRequest,
  PasskeyDeleteRequestSchema,
  type PasskeyIdParams,
  PasskeyIdParamsSchema,
  type PasskeyListResponse,
  PasskeyListResponseSchema,
  type PasskeyLoginOptionsResponse,
  PasskeyLoginOptionsResponseSchema,
  type PasskeyLoginRequest,
  PasskeyLoginRequestSchema,
  PasskeyRateLimitResponseSchema,
  type PasskeyRegisterRequest,
  PasskeyRegisterRequestSchema,
  type PasskeyRegistrationOptionsRequest,
  PasskeyRegistrationOptionsRequestSchema,
  type PasskeyRegistrationOptionsResponse,
  PasskeyRegistrationOptionsResponseSchema,
  PasskeySchema,
  TwoFactorRateLimitResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { z } from 'zod';
import { RequireAccess } from '../../../core/access/access.decorator.js';
import type { RequestHeaders } from '../../../core/client/client-platform.js';
import { requestLocale } from '../../../core/i18n/request-locale.js';
import { ApiZodResponse } from '../../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth.request.js';
import { CurrentSessionId } from '../decorators/current-session-id.decorator.js';
import { CurrentUser } from '../decorators/current-user.decorator.js';
import { Public } from '../decorators/public.decorator.js';
import { deliverRefreshToken } from '../session/refresh-delivery.js';
import { requestSessionClient } from '../session/session-client.js';
import { PasskeyService } from './passkey.service.js';

const unauthorizedResponse = z.object({
  statusCode: z.literal(401),
  message: z.string(),
  error: z.literal('Unauthorized'),
});

interface HeaderResponse {
  setHeader(name: string, value: string): unknown;
}

interface ClientRequest {
  headers: RequestHeaders & { 'user-agent'?: string; 'accept-language'?: string };
}

/** RFC 6585: the 429 body carries the wait, and so does Retry-After for non-JSON clients. */
async function withRetryAfter<T>(response: HeaderResponse, run: () => Promise<T>): Promise<T> {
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

/** Passkeys (UL-530): the account's list, registration, removal and the passkey sign-in. */
@Controller('auth')
export class PasskeyController {
  constructor(private readonly passkeys: PasskeyService) {}

  @Get('passkeys')
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List the account’s passkeys', operationId: 'Auth_passkeyList' })
  @ApiZodResponse(200, 'The passkeys, oldest first', PasskeyListResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  list(@CurrentUser() user: AuthenticatedUser): Promise<PasskeyListResponse> {
    return this.passkeys.list(user);
  }

  @Post('passkeys/registration-options')
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start adding a passkey',
    description:
      'Re-authenticates (the password if the account has one, the code if two-factor is on) and ' +
      'returns WebAuthn creation options; finish with `POST /auth/passkeys` within five minutes.',
    operationId: 'Auth_passkeyRegistrationOptions',
  })
  @ApiZodResponse(200, 'WebAuthn creation options', PasskeyRegistrationOptionsResponseSchema)
  @ApiZodResponse(400, 'Invalid password or code fields', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(
    403,
    'Invalid password or code, or a sign-in too old to stand in for them',
    HttpErrorResponse,
  )
  @ApiZodResponse(409, 'The account has the maximum number of passkeys', HttpErrorResponse)
  @ApiZodResponse(
    429,
    'Too many registrations or re-authentication attempts',
    z.union([PasskeyRateLimitResponseSchema, TwoFactorRateLimitResponseSchema]),
  )
  @ApiZodResponse(503, 'Passkeys are unavailable', HttpErrorResponse)
  registrationOptions(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Body({ schema: PasskeyRegistrationOptionsRequestSchema })
    body: PasskeyRegistrationOptionsRequest,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<PasskeyRegistrationOptionsResponse> {
    return withRetryAfter(response, () => this.passkeys.registrationOptions(user, sessionId, body));
  }

  @Post('passkeys')
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add a passkey', operationId: 'Auth_passkeyRegister' })
  @ApiZodResponse(201, 'The passkey was added', PasskeySchema)
  @ApiZodResponse(400, 'Invalid credential fields', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, 'The credential could not be verified', HttpErrorResponse)
  @ApiZodResponse(409, 'The account has the maximum number of passkeys', HttpErrorResponse)
  @ApiZodResponse(503, 'Passkeys are unavailable', HttpErrorResponse)
  register(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Body({ schema: PasskeyRegisterRequestSchema }) body: PasskeyRegisterRequest,
    @Req() request: ClientRequest,
  ): Promise<Passkey> {
    return this.passkeys.register(
      user,
      sessionId,
      body,
      request.headers['user-agent'],
      requestSessionClient(request.headers),
    );
  }

  @Post('passkeys/:id/delete')
  @RequireAccess({ kind: 'authenticated' })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Remove a passkey',
    description: 'Re-authenticates like `POST /auth/passkeys/registration-options`.',
    operationId: 'Auth_passkeyDelete',
  })
  @ApiZodResponse(200, 'The passkey was removed', LogoutResponseSchema)
  @ApiZodResponse(400, 'Invalid password or code fields', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(
    403,
    'Invalid password or code, or a sign-in too old to stand in for them',
    HttpErrorResponse,
  )
  @ApiZodResponse(404, 'No such passkey on the account', HttpErrorResponse)
  @ApiZodResponse(429, 'Too many attempts', TwoFactorRateLimitResponseSchema)
  async remove(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Param({ schema: PasskeyIdParamsSchema }) { id }: PasskeyIdParams,
    @Body({ schema: PasskeyDeleteRequestSchema }) body: PasskeyDeleteRequest,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<Record<string, never>> {
    await withRetryAfter(response, () => this.passkeys.remove(user, sessionId, id, body));
    return {};
  }

  @Post('login/passkey/options')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Start a passkey sign-in',
    description: 'WebAuthn request options for a discoverable passkey; no account is named.',
    operationId: 'Auth_passkeyLoginOptions',
  })
  @ApiZodResponse(200, 'WebAuthn request options', PasskeyLoginOptionsResponseSchema)
  @ApiZodResponse(429, 'Too many passkey attempts', PasskeyRateLimitResponseSchema)
  @ApiZodResponse(503, 'Passkeys are unavailable', HttpErrorResponse)
  signInOptions(
    @Ip() ip: string,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<PasskeyLoginOptionsResponse> {
    return withRetryAfter(response, () => this.passkeys.signInOptions(ip));
  }

  @Post('login/passkey')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign in with a passkey',
    description:
      'The passkey with user verification counts as both factors: the session is issued ' +
      'without the two-factor step.',
    operationId: 'Auth_passkeyLogin',
  })
  @ApiZodResponse(200, 'Access token issued', LoginResponseSchema)
  @ApiZodResponse(400, 'Invalid credential fields', ValidationErrorResponse)
  @ApiZodResponse(401, 'The passkey could not be verified', HttpErrorResponse)
  @ApiZodResponse(403, 'The account is blocked', HttpErrorResponse)
  @ApiZodResponse(429, 'Too many passkey attempts', PasskeyRateLimitResponseSchema)
  @ApiZodResponse(503, 'Passkeys are unavailable', HttpErrorResponse)
  async signIn(
    @Body({ schema: PasskeyLoginRequestSchema }) body: PasskeyLoginRequest,
    @Ip() ip: string,
    @Req() request: ClientRequest,
    @Res({ passthrough: true }) response: HeaderResponse,
  ): Promise<LoginResponse> {
    const client = requestSessionClient(request.headers);
    const { accessToken, refreshToken } = await withRetryAfter(response, () =>
      this.passkeys.signIn(
        body.credential,
        ip,
        request.headers['user-agent'],
        requestLocale(request.headers['accept-language']),
        client,
      ),
    );
    return { accessToken, ...deliverRefreshToken(response, client, refreshToken) };
  }
}
