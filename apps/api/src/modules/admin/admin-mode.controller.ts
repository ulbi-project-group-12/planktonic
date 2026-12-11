import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type AdminModeEnterRequest,
  AdminModeEnterRequestSchema,
  type AdminModeResponse,
  AdminModeResponseSchema,
  HttpErrorResponse,
  TwoFactorRateLimitResponseSchema,
  ValidationErrorResponse,
} from '@app/contracts';
import { HttpException } from '@nestjs/common';
import { z } from 'zod';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AdminModeService } from './admin-mode.service.js';
import { type AdminHttpRequest, adminRequestFacts } from './admin-request.js';

const unauthorizedResponse = z.object({
  statusCode: z.literal(401),
  message: z.string(),
  error: z.literal('Unauthorized'),
});

/**
 * Admin Mode of the current session (UL-544, ADR-0007 §4). These three routes are the only platform
 * routes that do not need the mode open; they still answer 404 to anyone without the platform role
 * and 403 `platform.two_factor_required` to a role holder without 2FA.
 */
@Controller('admin/mode')
@RequireAccess({ kind: 'platform', permission: 'platform.admin_mode', adminMode: 'optional' })
@ApiBearerAuth()
export class AdminModeController {
  constructor(private readonly adminMode: AdminModeService) {}

  @Get()
  @ApiOperation({ summary: 'Get Admin Mode of the current session', operationId: 'Admin_mode' })
  @ApiZodResponse(200, 'Admin Mode of the current session', AdminModeResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, 'Two-factor authentication is not enabled', HttpErrorResponse)
  status(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
  ): Promise<AdminModeResponse> {
    return this.adminMode.status({ userId: user.id, sessionId });
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Enter Admin Mode with an authentication or recovery code',
    operationId: 'Admin_enterMode',
  })
  @ApiZodResponse(200, 'Admin Mode is open', AdminModeResponseSchema)
  @ApiZodResponse(400, 'Invalid code field', ValidationErrorResponse)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(
    403,
    'Invalid authentication code, or two-factor authentication is not enabled',
    HttpErrorResponse,
  )
  @ApiZodResponse(429, 'Too many authentication code attempts', TwoFactorRateLimitResponseSchema)
  async enter(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Body({ schema: AdminModeEnterRequestSchema }) body: AdminModeEnterRequest,
    @Req() request: AdminHttpRequest,
    @Res({ passthrough: true }) response: { setHeader(name: string, value: string): unknown },
  ): Promise<AdminModeResponse> {
    try {
      return await this.adminMode.enter(
        { userId: user.id, sessionId, request: adminRequestFacts(request) },
        body.code,
      );
    } catch (error) {
      // RFC 6585: the 429 body carries the wait, and so does Retry-After for non-JSON clients.
      if (error instanceof HttpException && error.getStatus() === 429) {
        const limit = z
          .object({ retryAfterSeconds: z.number().int().positive() })
          .safeParse(error.getResponse());
        if (limit.success) response.setHeader('Retry-After', String(limit.data.retryAfterSeconds));
      }
      throw error;
    }
  }

  @Delete()
  @ApiOperation({ summary: 'Leave Admin Mode', operationId: 'Admin_exitMode' })
  @ApiZodResponse(200, 'Admin Mode is closed', AdminModeResponseSchema)
  @ApiZodResponse(401, 'Authentication required', unauthorizedResponse)
  @ApiZodResponse(403, 'Two-factor authentication is not enabled', HttpErrorResponse)
  exit(
    @CurrentUser() user: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: AdminHttpRequest,
  ): Promise<AdminModeResponse> {
    return this.adminMode.exit({ userId: user.id, sessionId, request: adminRequestFacts(request) });
  }
}
