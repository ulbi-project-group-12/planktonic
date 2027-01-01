import { Body, Controller, Header, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  type AdminAiGateRelease,
  type AdminAiGateReleaseRequest,
  AdminAiGateReleaseRequestSchema,
  AdminAiGateReleaseSchema,
  HttpErrorResponse,
  ValidationErrorResponse,
} from '@app/contracts';
import { RequireAccess } from '../../core/access/access.decorator.js';
import { ApiZodResponse } from '../../core/openapi/zod-decorators.js';
import type { AuthenticatedUser } from '../auth/auth.request.js';
import { CurrentSessionId } from '../auth/decorators/current-session-id.decorator.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { AdminAiGateService } from './admin-ai-gate.service.js';
import { type CallerRequest, callerOf } from './admin-caller.js';

/** Ends a mistaken pause of a shared AI provider (UL-848): in Admin Mode, with a reason. */
@Controller('admin/ai/gate')
@ApiBearerAuth()
export class AdminAiGateController {
  constructor(private readonly gate: AdminAiGateService) {}

  @Post('release')
  @HttpCode(HttpStatus.OK)
  @RequireAccess({ kind: 'platform', permission: 'platform.queues.manage' })
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'End the pause of a shared AI provider and wake the waiting jobs (journaled)',
    description:
      'What was counted today stays counted. When the provider is still overloaded, its next refusal pauses it again.',
    operationId: 'Admin_releaseAiGate',
  })
  @ApiZodResponse(200, 'What was ended, and how many jobs woke', AdminAiGateReleaseSchema)
  @ApiZodResponse(400, 'Unknown key, or no reason', ValidationErrorResponse)
  @ApiZodResponse(
    401,
    'Authentication required',
    HttpErrorResponse.pick({ statusCode: true, code: true, message: true }),
  )
  @ApiZodResponse(
    403,
    'Two-factor authentication is not enabled or Admin Mode is not open',
    HttpErrorResponse,
  )
  @ApiZodResponse(404, 'The caller is not a platform admin', HttpErrorResponse)
  @ApiZodResponse(
    503,
    'Redis did not answer (service.unavailable): ask again, a repeat does no harm',
    HttpErrorResponse,
  )
  release(
    @Body({ schema: AdminAiGateReleaseRequestSchema }) body: AdminAiGateReleaseRequest,
    @CurrentUser() admin: AuthenticatedUser,
    @CurrentSessionId() sessionId: string,
    @Req() request: CallerRequest,
  ): Promise<AdminAiGateRelease> {
    return this.gate.release(body, callerOf(admin, sessionId, request));
  }
}
